import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ActivityKind, ActivityRow, ActivitySample, SqlActivityRequest, SqlActivitySnapshot } from '@host/src/shared/types/sqlActivity';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { activityQueries } from './sqlActivityQueries';
import { validate as uuid } from 'uuid';
import type { AppStore } from '@host/src/main/storage/appStore';
import { activitySummary } from '@host/src/main/storage/activityArchive';
import type { ActivityArchiveRequest, ActivityArchiveState, ActivityArchiveView } from '@host/src/shared/types/sqlActivity';

const operations = new Map([
  ['statement/sql/select','SELECT'], ['statement/sql/update','UPDATE'],
  ['statement/sql/insert','INSERT'], ['statement/sql/delete','DELETE'],
  ['SELECT','SELECT'], ['UPDATE','UPDATE'], ['INSERT','INSERT'], ['DELETE','DELETE'],
]);
const states = new Map([
  ['active','执行中'], ['RUNNING','运行中'], ['LOCK WAIT','等待锁'], ['Lock','等待锁'],
  ['COMMITTING','提交中'], ['ROLLING BACK','回滚中'], ['idle in transaction','事务内空闲'],
  ['idle in transaction (aborted)','事务已中止，尚未结束'], ['Client','等待客户端'],
  ['IO','等待 I/O'], ['IPC','等待进程通信'], ['LWLock','等待轻量锁'], ['Timeout','等待计时器'],
  ['data lock','InnoDB 数据锁'], ['transactionid','事务 ID 锁'], ['relation','关系锁'],
  ['tuple','元组锁'], ['page','页锁'], ['virtualxid','虚拟事务锁'], ['advisory','咨询锁'],
]);
const unavailable = {
  mysql: {
    queries: '无法读取语句计时。请核对 Performance Schema 的 setup_consumers、threads 和 events_statements_current 读取权限。',
    transactions: '无法读取 InnoDB 事务。请核对 PROCESS 和 performance_schema.threads 读取权限。',
    locks: '无法读取 InnoDB 锁。请核对 PROCESS 和 performance_schema 中 threads、data_lock_waits 的读取权限。',
  },
  postgresql: {
    queries: '无法读取活动语句。请核对 pg_stat_activity 的读取权限。',
    transactions: '无法读取事务。请核对 pg_stat_activity 的读取权限。',
    locks: '无法读取锁等待。请核对 pg_locks、pg_stat_activity 和 pg_blocking_pids 的权限。',
  },
};

// A reconnect can have the same id and timestamp. Only the registry's live session
// object owns this secret. No per-database state or connection credentials are stored.
type Session = ReturnType<ConnectionRegistry['getSession']>;
const seeds = new WeakMap<Session,Buffer>();
function activityToken(session:Session, connectionId:string, database:string, epoch:number) {
  let seed = seeds.get(session);
  if (!seed) {
    seed = randomBytes(32);
    seeds.set(session,seed);
  }
  return createHmac('sha256',seed).update(JSON.stringify([connectionId,database,epoch])).digest('hex');
}

const validName=(s: unknown) => typeof s === 'string' && s.length > 0 && s.length <= 256 && !s.includes('\0');
const validToken=(token:unknown):token is string=>typeof token==='string' && /^[a-f0-9]{64}$/.test(token);
export function validateActivityRequest(value: unknown): asserts value is SqlActivityRequest {
  const req = value as Partial<SqlActivityRequest> | null;
  if (!req || typeof req !== 'object' || Array.isArray(req) || Object.keys(req).length !== 4 ||
      !['connectionId','database','requestId','sessionToken'].every(key=>Object.hasOwn(req,key)) ||
      !validName(req.requestId) || !validName(req.connectionId) || !validName(req.database) ||
      (req.sessionToken !== null && !validToken(req.sessionToken))) {
    throw Error('会话诊断只接受当前连接、数据库、请求编号和采样令牌。');
  }
}

function validateArchiveRequest(raw:unknown):asserts raw is ActivityArchiveRequest {
  const req=raw as ActivityArchiveRequest;
  if(!req || typeof req!=='object' || Array.isArray(req) || Object.keys(req).length!==5 ||
      !['connectionId','database','sessionToken','action','version'].every(key=>Object.hasOwn(req,key)) ||
      !validName(req.connectionId) || !validName(req.database) || !validToken(req.sessionToken) ||
      !['list','enable','disable','clear'].includes(req.action) ||
      (req.version!==null && (req.action==='list' || typeof req.version!=='string'||!uuid(req.version)))) {
    throw Error('本机采样摘要请求无效。');
  }
}

// Only a successful desktop connection binds a session to a saved profile.
// The renderer may manage retention but can never submit historical data.
export class ActivityArchives {
  private bindings=new WeakMap<Session,string>();
  constructor(private registry:Pick<ConnectionRegistry,'getSession'>,
              private store:Pick<AppStore,'activityArchive'|'connectionRevision'>) {}
  bind(session:Session,revision:string) { this.bindings.set(session,revision); }

  private check(id:string,db:string,token:string,epoch:number) {
    const session=this.registry.getSession(id);
    const {config}=session;
    if(config.id!==id || (config.type!=='mysql'&&config.type!=='postgresql') ||
       (config.database && config.database!==db) || this.bindings.get(session)!==this.store.connectionRevision(id) ||
       !timingSafeEqual(Buffer.from(token),Buffer.from(activityToken(session,id,db,epoch)))) {
      throw Error('采样范围已变化，请重连后打开会话诊断。');
    }
  }
  manage(req:unknown,epoch:number):ActivityArchiveView {
    validateArchiveRequest(req);
    const {connectionId,database,sessionToken,action,version}=req;
    this.check(connectionId,database,sessionToken,epoch);
    try {
      return this.store.activityArchive({connectionId,database},{action,version});
    }catch(error){
      if(error instanceof Error && /^(?:本机采样|已保留 \d+ 组摘要|连接配置已变化)/.test(error.message))throw error;
      throw Error('本机采样摘要操作失败，请检查工作区并重试。');
    }
  }
  record(id:string,snapshot:SqlActivitySnapshot,epoch:number):ActivityArchiveState|null {
    try {
      this.check(id,snapshot.database,snapshot.sessionToken,epoch);
      const {enabled,stale,count,version}=this.store.activityArchive({connectionId:id,database:snapshot.database},
        {action:'append',point:activitySummary(snapshot)});
      return {enabled,stale,count,version};
    } catch {
      // A local write failure must not hide the live diagnostic snapshot.
      return null;
    }
  }
}

function integer(value: unknown) {
  if (typeof value !== 'number' && (typeof value !== 'string' || !/^-?\d+$/.test(value))) throw Error();
  const n = Number(value);
  if (!Number.isSafeInteger(n)) throw Error();
  return n;
}

function project(kind: ActivityKind, row: Record<string,unknown>): ActivityRow {
  const session = integer(row.sid);
  const seconds = row.elapsed === null ? null : Math.max(0, integer(row.elapsed));
  if (session <= 0 || typeof row.status !== 'string') throw Error();
  const state = states.get(row.status) ?? '其他';
  const operation = kind === 'queries' ? operations.get(String(row.op)) ?? '其他' : '';
  if (kind !== 'locks' || row.blocker === null) return {session, seconds, operation, state};
  const blocker = integer(row.blocker);
  if (blocker < 0) throw Error();
  return {session, seconds, operation, state, blocker};
}

export async function readSqlActivity(
  registry: Pick<ConnectionRegistry,'getSession'|'getSqlAdapter'>,
  request: SqlActivityRequest,
  epoch: number,
  check: () => void,
  signal?: AbortSignal,
): Promise<SqlActivitySnapshot> {
  validateActivityRequest(request);
  const {connectionId, database} = request;
  const session = registry.getSession(connectionId);
  const {config} = session;
  const engine = config.type;
  if (engine !== 'mysql' && engine !== 'postgresql') throw Error('会话诊断仅支持 MySQL 8 和 PostgreSQL。');
  if (config.database && config.database !== database) throw Error('请选择连接指定的数据库。');
  const sessionToken = activityToken(session,connectionId,database,epoch);
  if (request.sessionToken !== null && !timingSafeEqual(Buffer.from(sessionToken),Buffer.from(request.sessionToken))) {
    throw Error('会话诊断范围已变化，请重新打开诊断。');
  }
  const adapter = registry.getSqlAdapter(connectionId);
  const statements = activityQueries[engine];
  const validate = () => {
    check();
    if (signal?.aborted || registry.getSession(connectionId) !== session || registry.getSqlAdapter(connectionId) !== adapter) {
      throw Error('会话诊断已取消或连接已更换。');
    }
  };

  // Each section is independent. A missing grant must not turn into an empty result.
  const read = async (sql: string) => {
    validate();
    assertReadOnlySql(sql, engine);
    try {
      const response = await adapter.executeQuery(sql, database, signal);
      const result = response.results[0];
      if (response.hasError || response.results.length !== 1 || result.error || result.cancelled ||
          !Array.isArray(result.rows) || result.rows.length > 101) return;
      return result.rows;
    } catch {
      // Connector errors can include raw queries or credentials.
      return;
    } finally {
      validate();
    }
  };

  const context = await read(statements.context);
  const info = context?.[0];
  if (context?.length !== 1 || info?.db !== database) throw Error('无法确认诊断目标库，请核对连接、库名和访问权限。');
  if (engine === 'mysql' && !/^8\./.test(String(info.server_version))) throw Error('MySQL 会话诊断需要 MySQL 8。');
  const notice = engine === 'postgresql' && info.broad !== true
    ? '当前账号可能只能查看自己的会话。请向管理员核对 pg_read_all_stats 权限。' : undefined;
  const sample = async (kind: ActivityKind): Promise<ActivitySample> => {
    const fail = (error: string): ActivitySample => ({sampledAt:Date.now(), rows:[], truncated:false, error});
    if (engine === 'mysql') {
      if (Number(info.monitoring) !== 1) return fail('Performance Schema 未启用，无法采样。');
      if (kind === 'queries') {
        const consumers = await read(activityQueries.mysql.consumers);
        if (!consumers?.[0]) return fail(unavailable.mysql.queries);
        if (Number(consumers[0].enabled_count) !== 3) return fail('Performance Schema 未启用当前语句采集，请核对 setup_consumers。');
      }
    } else {
      if (info.monitoring !== 'on') return fail('活动跟踪未启用，请核对 track_activities。');
      if (kind === 'locks' && Number(info.server_version) < 140000) return fail('锁等待计时需要 PostgreSQL 14 或以上版本。');
    }
    const rows = await read(statements[kind]);
    if (!rows) return fail(unavailable[engine][kind]);
    try {
      return {sampledAt:Date.now(), rows:rows.slice(0,100).map(row=>project(kind,row)), truncated:rows.length > 100};
    } catch {
      return fail('诊断结果格式无效，请核对服务端与连接器版本。');
    }
  };
  const queries = await sample('queries');
  const transactions = await sample('transactions');
  const locks = await sample('locks');
  validate();
  return {engine, database, sessionToken, notice, queries, transactions, locks};
}
