import type { QueryExecutionResponse } from '../sdk/driver';
import { boundError, validateBoundSql, type BoundValue } from './boundSql';
import { manualStatement, type ManualStatement } from './manualSql';
import { namedRow, uniqueLabels } from './sqlGrid';

export interface TransactionConnection {
  begin(): Promise<void>;
  execute(sql: string, statement: ManualStatement, check: () => void, values?: BoundValue[]): Promise<{
    names: string[]; rows: unknown[][]; affectedRows?: number;
  }>;
  finish(commit: boolean): Promise<void>;
  cancel(): Promise<void>;
  destroy(): void;
}

type Acquire = (lost: () => void) => Promise<TransactionConnection>;
const closed = '手动事务连接已关闭，请重新开始事务。';

/** Each lease owns a native connection that is never returned to a shared pool. */
class Transaction {
  private state: 'starting' | 'idle' | 'executing' | 'finishing' | 'closed' = 'starting';
  private connection?: TransactionConnection;
  private rejectActive?: (error: Error) => void;
  private cleanup?: Promise<void>;
  private cancelled = false;
  private hasBound = false;

  constructor(
    private readonly engine: 'mysql' | 'postgresql',
    private readonly database: string,
    private readonly remove: () => void,
  ) {}

  private destroy() {
    this.state = 'closed';
    this.remove();
    const connection = this.connection;
    this.connection = undefined;
    connection?.destroy();
  }

  private lost = () => {
    if (this.state === 'closed') return;
    this.rejectActive?.(Error(closed));
    this.destroy();
  };

  private check = () => {
    if (this.state === 'closed' || this.cancelled) throw Error(closed);
  };

  private async run<T>(operation: () => Promise<T>) {
    this.check();
    // A socket may disappear while an operation is pending, before its callback fires.
    const failed = new Promise<never>((_, reject) => { this.rejectActive = reject; });
    try {
      const result = await Promise.race([operation(), failed]);
      this.check();
      return result;
    } finally {
      this.rejectActive = undefined;
    }
  }

  async begin(acquire: Acquire) {
    try {
      const connection = await acquire(this.lost);
      if (this.state === 'closed') { connection.destroy(); throw Error(closed); }
      this.connection = connection;
      await this.run(() => connection.begin());
      this.state = 'idle';
      return {
        execute: (sql: string, signal?: AbortSignal) => this.execute(sql, signal),
        executeBound: (sql: string, values: BoundValue[], signal?: AbortSignal) => this.execute(sql, signal, { values }),
        finish: this.finish,
        active: () => !this.cancelled && (this.state === 'idle' || this.state === 'executing'),
      };
    } catch (error) {
      this.destroy();
      throw error;
    }
  }

  private abort = () => {
    if (this.state !== 'executing' || this.cancelled) return;
    this.cancelled = true;
    const connection = this.connection!;
    // Keep the backend leased until the cancellation request ends. Closing the
    // socket then rolls back the transaction, including any preceding statements.
    this.cleanup = connection.cancel().catch(() => {}).finally(() => this.destroy());
    this.rejectActive?.(Error('已取消查询，手动事务已停止。'));
  };

  private async execute(sql: string, signal?: AbortSignal, bound?: { values: BoundValue[] }): Promise<QueryExecutionResponse> {
    if (this.state !== 'idle') throw Error(this.state === 'closed' ? closed : '手动事务正在执行其他操作。');
    const start = performance.now();
    this.state = 'executing';
    signal?.addEventListener('abort', this.abort, { once: true });
    try {
      if (signal?.aborted) throw Error('已取消查询。');
      const values = bound && validateBoundSql(sql, bound.values, this.engine).values;
      const statement = manualStatement(sql, this.engine, this.database, values?.length);
      this.hasBound ||= !!values;
      const result = await this.run(() => this.connection!.execute(sql, statement, this.check, values));
      const names = uniqueLabels(result.names);
      const rows = result.rows.map(row => namedRow(names, row));
      const durationMs = Math.round(performance.now() - start);
      this.state = 'idle';
      return {
        hasError: false, totalDurationMs: durationMs,
        results: [{
          sql, columns: names.map(name => ({ name })), rows, rowCount: rows.length,
          durationMs, affectedRows: result.affectedRows,
        }],
      };
    } catch (cause) {
      let error = this.cancelled || signal?.aborted ? '已取消查询，手动事务已停止。'
        : this.hasBound ? boundError : cause instanceof Error ? cause.message : String(cause);
      if (this.cleanup) await this.cleanup;
      else if (this.connection) {
        this.state = 'idle';
        try { await this.finish(false); } catch { error += ' 回滚未获确认，连接已关闭。'; }
      }
      const durationMs = Math.round(performance.now() - start);
      return {
        hasError: true, totalDurationMs: durationMs,
        results: [{ sql, columns: [], rows: [], rowCount: 0, durationMs, error, cancelled: this.cancelled || !!signal?.aborted }],
      };
    } finally {
      signal?.removeEventListener('abort', this.abort);
    }
  }

  readonly finish = async (commit: boolean): Promise<void> => {
    if (typeof commit !== 'boolean') throw Error('请明确选择提交或回滚。');
    if (this.state === 'closed') {
      if (commit) throw Error(closed);
      return;
    }
    if (this.state !== 'idle') {
      if (commit) throw Error('手动事务正忙，无法提交。');
      if (this.state === 'executing') { this.abort(); await this.cleanup; }
      else this.lost();
      return;
    }
    this.state = 'finishing';
    try {
      await this.run(() => this.connection!.finish(commit));
    } catch (error) {
      // Deferred constraint errors can contain values bound in an earlier statement.
      const reason = this.hasBound ? boundError : error instanceof Error ? error.message : String(error);
      if (commit) throw Error('未能确认事务提交结果，请核对数据库。' + reason);
      throw Error('未能确认回滚结果。' + reason);
    } finally {
      this.destroy();
    }
  };
}

/** Adapter-owned lifetime. Disconnect invalidates open and still-connecting leases. */
export class ManualSessions {
  private readonly active = new Set<Transaction>();
  private connected = false;

  enable() { this.connected = true; }

  async open(engine: 'mysql' | 'postgresql', database: string, acquire: Acquire) {
    if (!this.connected) throw Error(closed);
    if (typeof database !== 'string' || !database.trim() || database.includes('\0')) throw Error('请先选择事务数据库。');
    const session = new Transaction(engine, database, () => this.active.delete(session));
    this.active.add(session);
    return session.begin(acquire);
  }

  async disconnect() {
    this.connected = false;
    await Promise.allSettled(Array.from(this.active, session => session.finish(false)));
  }
}
