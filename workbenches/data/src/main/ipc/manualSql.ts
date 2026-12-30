import { randomUUID } from 'node:crypto';
import type { WebContents } from 'electron';
import type { SqlTransaction } from '@host/sdk/adapter';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';

interface Lease {
  database?: string;
  token: string;
  owner: WebContents;
  connectionId: string;
  tabKey: string;
  adapter: object;
  tx: SqlTransaction;
  pending?: AbortController;
  protectedWrite?:boolean;
  revision?:number;
  timer?: ReturnType<typeof setTimeout>;
  expires: number;
  dispose: () => void;
}

const ended = '手动事务已结束或连接已更换，请重新检查数据。';

/** The renderer holds an opaque handle. It cannot supply a backend PID or rebind an existing transaction. */
export class ManualSqlSessions {
  private readonly live = new Map<string, Lease>();
  private readonly tabs = new Set<string>();
  constructor(private registry: Pick<ConnectionRegistry,'getSession'>, private idleMs = 300_000) {}

  async open(owner: WebContents, tab: string, connectionId: string, database?: string) {
    if (!tab || typeof tab !== 'string' || (database != null && typeof database !== 'string')) throw Error('事务参数无效。');
    const {adapter,config} = this.registry.getSession(connectionId);
    const begin = adapter.capabilities?.['sql.manual-transaction'];
    if (config.readOnly) throw Error('只读连接不能开启写事务。');
    if (typeof begin !== 'function') throw Error('连接器没有提供独立事务会话。');
    const tabKey = owner.id + '/' + tab;
    if (this.tabs.has(tabKey)) throw Error('当前标签已在事务中。');
    if (this.tabs.size >= 4) throw Error('请先结束其他手动事务，再开启新事务。');
    this.tabs.add(tabKey);
    const token = randomUUID();
    let disposed = false;
    const dispose = () => {
      disposed = true;
      const item = this.live.get(token);
      if (item) void this.abort(item);
    };
    owner.once('destroyed',dispose);
    owner.once('render-process-gone',dispose);
    owner.once('did-navigate',dispose);
    let tx: SqlTransaction | undefined;
    try {
      tx = await begin(database);
      if (!tx || typeof tx.execute !== 'function' || typeof tx.finish !== 'function' || typeof tx.active !== 'function' || !tx.active()) {
        throw Error('事务接口不可用。');
      }
      if (disposed || owner.isDestroyed() || this.registry.getSession(connectionId).adapter !== adapter) throw Error(ended);
      const entry = {owner,token,tabKey,connectionId,database,adapter,tx,dispose,expires:0};
      this.live.set(token,entry);
      this.arm(entry);
      return token;
    } catch (error) {
      this.detach({owner,token,tabKey,dispose});
      if (tx && typeof tx.finish === 'function') await tx.finish(false);
      throw error;
    }
  }

  private arm(entry: Lease) {
    entry.expires = Date.now() + this.idleMs;
    entry.timer = setTimeout(() => { void this.abort(entry); }, this.idleMs);
    entry.timer.unref?.();
  }

  private detach({owner,token,tabKey,dispose}: Pick<Lease,'owner'|'token'|'tabKey'|'dispose'>) {
    clearTimeout(this.live.get(token)?.timer);
    this.live.delete(token);
    this.tabs.delete(tabKey);
    owner.removeListener('destroyed',dispose);
    owner.removeListener('render-process-gone',dispose);
    owner.removeListener('did-navigate',dispose);
  }

  private async abort(entry: Lease) {
    if (!this.live.has(entry.token)) return;
    this.detach(entry);
    entry.pending?.abort();
    try { await entry.tx.finish(false); }
    catch { /* The driver retires the lease even when the server is no longer reachable. */ }
  }

  active(owner: WebContents, token: string) {
    const entry = this.live.get(token);
    if (!entry || entry.owner !== owner) return false;
    try {
      const {adapter, config} = this.registry.getSession(entry.connectionId);
      if (adapter === entry.adapter && !config.readOnly && entry.tx.active() && (entry.pending || Date.now() < entry.expires)) return true;
    } catch { /* A disconnected adapter must never be replaced under an existing token. */ }
    void this.abort(entry);
    return false;
  }

  source(owner: WebContents, token: string) {
    if (!this.active(owner, token)) throw Error(ended);
    const lease=this.live.get(token)!;
    const { connectionId, database, protectedWrite, revision } = lease;
    return { session: this.registry.getSession(connectionId), database, protectedWrite,
      unchanged: () => this.active(owner,token) && !lease.pending && lease.revision===revision,
      active: () => this.active(owner, token) };
  }

  private take(owner: WebContents, token: string) {
    if (!this.active(owner,token)) throw Error(ended);
    const entry = this.live.get(token)!;
    if (entry.pending) throw Error('请等待本次执行结束。');
    clearTimeout(entry.timer);
    return entry;
  }

  async execute(owner: WebContents, token: string, sql: string, signal?: AbortSignal, protectedWrite=false,
      values?:import('@host/sdk/adapter').SqlBoundValue[]) {
    const entry = this.take(owner, token);
    entry.revision=(entry.revision ?? 0)+1;
    if (protectedWrite) entry.protectedWrite=true;
    const controller = new AbortController();
    entry.pending = controller;
    const stop = () => controller.abort();
    signal?.addEventListener('abort',stop,{once:true});
    try {
      if (signal?.aborted) throw Error('已取消事务内查询。');
      if(values && typeof entry.tx.executeBound!=='function') throw Error('手动事务不支持原生参数绑定。');
      const result = values ? await entry.tx.executeBound!(sql,values,controller.signal)
        : await entry.tx.execute(sql,controller.signal);
      if (result.hasError || result.results.some(r=>r.cancelled || r.error)) await this.abort(entry);
      else if (controller.signal.aborted || !this.active(owner,token)) throw Error(ended);
      else this.arm(entry);
      return result;
    } catch (error) {
      await this.abort(entry);
      throw error;
    } finally {
      signal?.removeEventListener('abort',stop);
      entry.pending = undefined;
    }
  }

  async finish(owner: WebContents, token: string, commit: boolean) {
    if (typeof commit !== 'boolean') throw Error('请明确选择提交或回滚。');
    const entry = this.take(owner,token);
    this.detach(entry);
    try { await entry.tx.finish(commit); }
    catch { throw Error('无法确认事务' + (commit ? '提交' : '回滚') + '结果，请重新读取数据，勿重复提交。'); }
  }
}
