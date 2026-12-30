import { randomUUID } from 'node:crypto';
import type { IpcMainInvokeEvent, WebContents } from 'electron';
import type { QueryExecutionResponse } from '@host/src/shared/types/database';
import { isProduction } from '@host/src/shared/utils/production';
import { bindParameters, sqlParameters, type SqlParameter } from '@host/src/shared/utils/sqlParameters';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { WorkspaceAccess } from '@host/src/main/security/access';
import type { AppStore } from '@host/src/main/storage/appStore';
import { ProductionDeclined, type WriteTarget } from '@host/src/main/ipc/production';

interface Target { tab: string; connectionId: string; database: string }
export interface TemporarySqlOpen extends Target { minutes: 1 | 5 }
export interface TemporarySqlRequest extends Target { token: string; sql: string; params?: SqlParameter[] }
export interface TemporaryUnlockTarget {
  connectionId: string;
  name: string;
  database: string;
  minutes: 1 | 5;
  production: boolean;
}

interface Lease extends Target {
  owner: WebContents;
  token: string;
  epoch: number;
  base: ReturnType<ConnectionRegistry['getSession']>;
  expires: number;
  deadline: number;
  pending?: AbortController;
  dispose: () => void;
}

class WriteError extends Error {}
class FinalizingError extends WriteError {
  constructor(message: string, readonly status: 'success' | 'error', readonly rowCount?: number) {
    super(message);
  }
}

// Abort describes an intent. Once COMMIT is sent, only the database can resolve its outcome.
export function temporaryFailureOutcome(error: unknown, aborted: boolean): {
  status: 'success' | 'cancelled' | 'error'; rowCount?: number; errorMessage?: string;
} {
  if (error instanceof FinalizingError) {
    return error.status === 'success' ? { status: 'success', rowCount: error.rowCount }
      : { status: 'error', errorMessage: error.message };
  }
  return { status: aborted || error instanceof ProductionDeclined ? 'cancelled' : 'error' };
}
const expired = '临时写入已失效或连接已变化，请重新核对。';
const unsupported = '仅支持一条简单的 INSERT、UPDATE 或 DELETE。请去掉脚本、注释、跨库引用和特殊转义。';
const canceled = '临时写入已取消。';
const uncertain = '无法确认提交结果。请重新读取数据库，勿重复提交。';

function validTarget(req: Target) {
  return req && [req.tab, req.connectionId, req.database].every(s => typeof s === 'string' &&
    s.length > 0 && s.length <= 256 && s === s.trim() && !/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(s));
}

// Check the operation, target and statement boundary before opening a writable adapter.
// The signed transaction driver subsequently verifies the complete single-table grammar.
function statement(sql: string, dialect: 'mysql' | 'postgresql', database: string) {
  if (typeof sql !== 'string' || sql.length > 4194304 || /[\\\0]/.test(sql)) throw new WriteError(unsupported);
  const head = /^[ \t\r\n]*(INSERT[ \t\r\n]+INTO|UPDATE|DELETE[ \t\r\n]+FROM)[ \t\r\n]+/i.exec(sql);
  if (!head) throw new WriteError(unsupported);
  const quote = dialect === 'mysql' ? '\x60' : '"';
  let at = head[0].length;
  const name = () => {
    const match = /^[a-z_][a-z0-9_]*/i.exec(sql.slice(at));
    if (match) {
      at += match[0].length;
      return dialect === 'postgresql' ? match[0].toLowerCase() : match[0];
    }
    if (sql[at] !== quote) throw new WriteError(unsupported);
    const end = sql.indexOf(quote, ++at);
    const value = sql.slice(at, end);
    if (end < 0 || !value || /[.\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/.test(value)) throw new WriteError(unsupported);
    at = end + 1;
    return value;
  };
  const first = name();
  let table = first;
  const separator = /^[ \r\n\t]*\.[ \r\n\t]*/.exec(sql.slice(at));
  if (separator) {
    if (dialect === 'mysql' && first !== database) throw new WriteError(unsupported);
    at += separator[0].length;
    table += '.' + name();
  }
  if (at < sql.length && !/[ \r\n\t(;]/.test(sql[at])) throw new WriteError(unsupported);
  for (; at < sql.length; at++) {
    const ch = sql[at];
    if (ch === "'" || ch === quote) {
      for (++at; at < sql.length; at++) {
        if (sql[at] !== ch) continue;
        if (sql[at + 1] !== ch) break;
        at++;
      }
      if (at === sql.length) throw new WriteError(unsupported);
    } else if (ch === ';') {
      if (/[^ \r\n\t]/.test(sql.slice(at + 1))) throw new WriteError(unsupported);
      break;
    } else if (ch === '#' || ch === '$' || ch === '?' || ch === '@' ||
        sql.startsWith('--', at) || sql.startsWith('/*', at)) throw new WriteError(unsupported);
  }
  return { table, action: '临时写入 · ' + head[1].split(/\s/)[0].toUpperCase() };
}

export class TemporarySqlWrites {
  private readonly leases = new Map<string, Lease>();

  constructor(
    private readonly registry: ConnectionRegistry,
    private readonly store: Pick<AppStore, 'getConnectionById' | 'resolveConnection'>,
    private readonly access: Pick<WorkspaceAccess, 'requireOwner' | 'epoch' | 'requireOpen'>,
    private readonly approveUnlock: (target: TemporaryUnlockTarget) => Promise<boolean>,
    private readonly reviewWrite: (id: string, target: WriteTarget) => Promise<boolean>,
  ) {}

  private current(event: IpcMainInvokeEvent, lease: Lease) {
    try {
      this.access.requireOwner(event);
      this.access.requireOpen(lease.epoch);
      const saved = this.store.getConnectionById(lease.connectionId);
      const base = this.registry.getSession(lease.connectionId);
      if (this.leases.get(lease.token) !== lease || lease.owner !== event.sender || event.sender.isDestroyed() ||
          base !== lease.base || !saved || saved.readOnly !== true || base.config.readOnly !== true ||
          saved.updatedAt !== base.config.updatedAt || saved.type !== base.config.type ||
          (lease.expires && (Date.now() >= lease.expires || performance.now() >= lease.deadline))) {
        throw new WriteError(expired);
      }
      return saved;
    } catch {
      lease.dispose();
      throw new WriteError(expired);
    }
  }

  async open(event: IpcMainInvokeEvent, req: TemporarySqlOpen) {
    const epoch = this.access.epoch;
    this.access.requireOwner(event);
    this.access.requireOpen(epoch);
    if (!validTarget(req) || (req.minutes !== 1 && req.minutes !== 5) ||
        Object.keys(req).some(k => !['tab','connectionId','database','minutes'].includes(k))) {
      throw new WriteError('请指定当前标签页、连接、数据库和 1 或 5 分钟。');
    }
    const { tab, connectionId, database, minutes } = req;
    const owner = event.sender;
    if ([...this.leases.values()].some(s => s.owner === owner && s.tab === tab)) {
      throw new WriteError('当前标签页已申请临时写入，请先恢复只读。');
    }
    const base = this.registry.getSession(connectionId);
    if (base.config.readOnly !== true || !['mysql','postgresql'].includes(base.config.type) ||
        base.adapter.kind !== 'sql' || !base.driver?.profile.capabilities.includes('sql.manual-transaction')) {
      throw new WriteError('请使用支持独立事务的只读 MySQL 或 PostgreSQL 连接。');
    }

    const token = randomUUID();
    let timer: NodeJS.Timeout | undefined;
    const dispose = () => {
      if (!this.leases.delete(token)) return;
      clearTimeout(timer);
      unsubscribe();
      owner.removeListener('destroyed', dispose);
      owner.removeListener('render-process-gone', dispose);
      owner.removeListener('did-navigate', dispose);
      lease.pending?.abort();
    };
    const lease: Lease = { token, epoch, tab, connectionId, database, owner, base, dispose, expires: 0, deadline: 0 };
    this.leases.set(token, lease);
    const unsubscribe = this.registry.subscribeSessionClosed(id => { if (id === connectionId) dispose(); });
    owner.once('destroyed', dispose);
    owner.once('render-process-gone', dispose);
    owner.once('did-navigate', dispose);
    try {
      const config = this.current(event, lease);
      const name = config.name.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g, '�');
      const approved = await this.approveUnlock({ connectionId, database, name, minutes, production: isProduction(config, database) });
      this.current(event, lease);
      if (approved !== true) throw new WriteError('已取消临时写入授权。');
      const lifetime = minutes * 60_000;
      lease.expires = Date.now() + lifetime;
      lease.deadline = performance.now() + lifetime;
      timer = setTimeout(dispose, lifetime);
      timer.unref?.();
      return { token, expires: lease.expires };
    } catch (error) {
      dispose();
      throw error instanceof WriteError ? error : new WriteError('未能确认临时写入授权。');
    }
  }

  revoke(event: IpcMainInvokeEvent, token: string) {
    this.access.requireOwner(event);
    const lease = this.leases.get(token);
    if (lease?.owner === event.sender) lease.dispose();
  }

  clear() {
    for (const lease of this.leases.values()) lease.dispose();
  }

  async execute(event: IpcMainInvokeEvent, req: TemporarySqlRequest, signal?: AbortSignal): Promise<QueryExecutionResponse> {
    this.access.requireOwner(event);
    const lease = this.leases.get(req?.token);
    if (!lease?.expires || !validTarget(req) || lease.owner !== event.sender || req.tab !== lease.tab ||
        req.database !== lease.database || req.connectionId !== lease.connectionId ||
        Object.keys(req).some(k => !['tab','connectionId','database','token','sql','params'].includes(k))) {
      throw new WriteError(expired);
    }
    if (lease.pending) throw new WriteError('请等待上一次临时写入结束。');
    const { database, connectionId } = lease;
    const { sql, params } = req;
    const type = lease.base.config.type;
    if (type !== 'mysql' && type !== 'postgresql') throw new WriteError(expired);
    const target = statement(sql, type, database);
    const bound = params === undefined && !sqlParameters(sql, type).length ? undefined : bindParameters(sql, type, params ?? []);
    const controller = lease.pending = new AbortController();
    const stop = () => controller.abort();
    signal?.addEventListener('abort', stop, { once: true });
    const check = (inner?: AbortSignal) => {
      const config = this.current(event, lease);
      if (signal?.aborted || controller.signal.aborted || inner?.aborted) throw new WriteError(canceled);
      return config;
    };
    let committing = false;
    let committedRows: number | undefined;
    try {
      const config = check();
      const approved = await this.reviewWrite(connectionId, { database, ...target });
      const saved = check();
      if (isProduction(config, database) && approved !== true) throw new WriteError('未获生产写入授权。');
      // Only the registry receives resolved credentials. The lease holds the original read-only session.
      const result = await this.registry.withTemporarySql(lease.base, this.store.resolveConnection(saved),
        controller.signal, async (adapter, inner) => {
          check(inner);
          const tx = await adapter.capabilities!['sql.manual-transaction']!(database);
          try {
            check(inner);
            if (!tx.active() || (bound && typeof tx.executeBound !== 'function')) throw new WriteError('临时事务不支持此操作。');
            const response = bound ? await tx.executeBound!(bound.sql, bound.values, inner) : await tx.execute(sql, inner);
            check(inner);
            const [set] = response.results;
            if (!tx.active() || response.hasError !== false || response.results.length !== 1 || !set || set.error ||
                set.cancelled || !Number.isSafeInteger(set.affectedRows) || set.affectedRows! < 0 ||
                !Array.isArray(set.columns) || !Array.isArray(set.rows) || set.rowCount !== set.rows.length) {
              throw new WriteError('临时写入未完成，请核对语句、权限和约束。');
            }
            const result: QueryExecutionResponse = {
              hasError: false, totalDurationMs: response.totalDurationMs,
              results: [{ sql, columns: set.columns, rows: set.rows, rowCount: set.rowCount,
                durationMs: set.durationMs, affectedRows: set.affectedRows }],
            };
            check(inner);
            committing = true;
            await tx.finish(true);
            committedRows = result.results[0].affectedRows;
            return result;
          } finally {
            if (!committing && tx.active()) {
              try { await tx.finish(false); }
              catch {
                lease.dispose();
                throw new FinalizingError('回滚未获确认，请核对数据库，勿重复提交。', 'error');
              }
            }
          }
        });
      check();
      return result;
    } catch (error) {
      if (committing) lease.dispose();
      if (committedRows !== undefined) throw new FinalizingError(
        '数据库已确认提交，但授权或会话已结束。请刷新数据，勿重复提交。', 'success', committedRows);
      if (committing) throw new FinalizingError(uncertain, 'error');
      if (error instanceof WriteError) throw error;
      if (error instanceof ProductionDeclined) throw new ProductionDeclined('已取消生产环境写入。');
      if (signal?.aborted || controller.signal.aborted) throw new WriteError(canceled);
      throw new WriteError('临时写入未完成，请核对连接、授权和语句。');
    } finally {
      signal?.removeEventListener('abort', stop);
      lease.pending = undefined;
    }
  }
}
