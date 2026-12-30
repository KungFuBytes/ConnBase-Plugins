import {
  assertReadOnlySql,
  buildDDLStatements,
  quoteIdent,
  splitSqlStatements,
  type ApplyMutationsRequest,
  type ApplyMutationsResult,
  type ConnectionConfig,
  type DDLChangeRequest,
  type DatabaseTree,
  type QueryExecutionResponse,
  type QueryResultSet,
  type SqlAdapter,
  type TableDataRequest,
  type TableDataResponse,
  type TableMeta,
  type TableStructure,
} from '../../sdk/driver';
import { compileBatch, expectOne, failedBatch, namedRow, uniqueLabels } from '../../drivers/sqlGrid';
import { boundError, validateBoundSql, type BoundValue } from '../../drivers/boundSql';
import fs from 'node:fs';
import { randomUUID } from 'node:crypto';
import { consumeRows, verifiedBatches, verifyFields, type SqlRowStream, type SqlVerifiedAppend } from '../../drivers/tableStream';
import type { SqlVerifiedMerge } from '../../drivers/tableStream';
import { mergeBatches, mergeRequest } from '../../drivers/verifiedMerge';
import { batchDigest, batchOperation, batchRequest, writeBatch, type BatchTable, type SqlVerifiedBatch } from '../../drivers/verifiedBatch';
import { replaceRequest, replaceRows, type SqlVerifiedReplace } from '../../drivers/verifiedReplace';
import { deleteRequest, deleteRows, type SqlVerifiedDelete } from '../../drivers/verifiedDelete';
import { schemaDigest, schemaRequest, withSchemaWork, type SqlSchemaSession } from '../../drivers/schemaSession';
import { checkReplacementValues, replacementIdentity } from './replaceTable';
import { inspectSqlite, verifyIndexOwners } from './schemaSession';
import { createRequest, type SqlSchemaCreate } from '../../drivers/schemaCreate';
import { cycleRequest, rolledBackCycle, type SqlSchemaCycle } from '../../drivers/schemaCycle';
import { createSqlite, createSqliteCycle } from './schemaCreate';
import { catalogRequest, type SqlCatalogSearch } from '../../drivers/catalogSearch';
import { sqliteCatalog, visibleObjects } from './catalog';
import path from 'node:path';
import initSqlJs, { type Database as SqlJsDatabase, type SqlJsStatic } from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url&inline';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

class SqliteSessionError extends Error {}

type SqliteStreamRequest = Parameters<SqlRowStream>[0] & { requireCommitted?: boolean };

// hex(TEXT) returns bytes in the main database encoding. UTF-16 bytes can be
// valid UTF-8 for an entirely different value, so a strict decoder alone is insufficient.
function requireUtf8(db: SqlJsDatabase) {
  if (db.exec('PRAGMA main.encoding')[0]?.values[0]?.[0] !== 'UTF-8') {
    throw new SqliteSessionError('仅支持 UTF-8 编码的 SQLite 数据库，请先核对主库编码。');
  }
}

// export() reopens only main. A temporary object can shadow a table in main,
// so a copied statement could silently resolve its target to another table.
function requireStandalone(db: SqlJsDatabase) {
  const databases = db.exec('PRAGMA database_list')[0]?.values;
  if (!databases?.some(row => row[1] === 'main') ||
      databases.some(row => row[1] !== 'main' && row[1] !== 'temp') ||
      db.exec('SELECT 1 FROM temp.sqlite_master LIMIT 1')[0]?.values.length) {
    throw new SqliteSessionError('SQLite 会话存在临时对象或附加库，无法独立写入或导出。请先清理临时对象并分离附加库。');
  }
}

// sql.js does not expose sqlite3_get_autocommit. A failed BEGIN must never
// be paired with a ROLLBACK since the transaction belongs to the SQL editor.
function inTransaction(db: SqlJsDatabase) {
  try { db.run('BEGIN'); }
  catch (err) {
    if (err instanceof Error && err.message === 'cannot start a transaction within a transaction') return true;
    throw err;
  }
  db.run('ROLLBACK');
  return false;
}

function writeTransaction(db: SqlJsDatabase, write: () => void) {
  requireStandalone(db);
  db.run('BEGIN');
  try {
    write();
    db.run('COMMIT');
  } catch (err) {
    try { db.run('ROLLBACK'); } catch { /* SQLite may already have rolled back. */ }
    throw err;
  }
}

async function writableCopy(original: SqlJsDatabase) {
  if (inTransaction(original)) throw new SqliteSessionError('请先提交或回滚当前 SQL 事务。');
  requireStandalone(original);
  const SQL = await loadSqlJs();
  return cloneDb(original, SQL);
}

function cloneDb(original: SqlJsDatabase, SQL: SqlJsStatic) {
  const data = original.export();
  original.run('PRAGMA foreign_keys=ON');
  const db = new SQL.Database(data);
  db.run('PRAGMA foreign_keys=ON');
  return db;
}

export async function loadSqlJs(): Promise<SqlJsStatic> {
  sqlJsPromise ??= initSqlJs({ wasmBinary: Buffer.from(wasmUrl.slice(wasmUrl.indexOf(',') + 1), 'base64') });
  return sqlJsPromise;
}

export class SqliteAdapter implements SqlAdapter {
  readonly capabilities: Readonly<Record<string, unknown>>;
  private busy?: { abort: () => void; done: Promise<void> };
  private fileStamp?: string;
  private unsavedChanges = false;
  readonly kind = 'sql' as const;
  private db: SqlJsDatabase | null = null;
  private readonly filePath: string;
  private readonly isMemory: boolean;
  private readonly instanceId = randomUUID();
  private createGeneration = '';
  private readonly readOnly: boolean;

  constructor(private readonly config: ConnectionConfig) {
    this.filePath = config.filePath || config.database || ':memory:';
    this.isMemory = this.filePath === ':memory:';
    this.readOnly = Boolean(config.readOnly);
    this.capabilities = { 'sql.safe-mutations': true, 'sql.stream-rows': this.streamRows, 'sql.committed-stream': true,
      ...(config.type === 'sqlite' && { 'sql.schema-session': this.schemaSession, 'sql.schema-create': this.schemaCreate,
        'sql.catalog-search': this.catalogSearch }),
      'sql.bound-query': this.executeBound,
      ...(!this.readOnly && {'sql.verified-append': this.appendRows, 'sql.verified-merge': this.mergeRows}),
      ...(!this.readOnly && config.type === 'sqlite' && { 'sql.verified-replace': this.replaceTable, 'sql.verified-delete': this.deleteSelected,
        'sql.verified-batch': this.batchRows, 'sql.schema-cycle': this.schemaCycle }) };
  }

  async connect(): Promise<void> {
    const SQL = await loadSqlJs();
    if (!this.isMemory && fs.existsSync(this.filePath)) {
      this.fileStamp = this.stamp();
      const fileBuf = fs.readFileSync(this.filePath);
      this.db = new SQL.Database(new Uint8Array(fileBuf));
    } else {
      this.db = new SQL.Database();
      if (!this.isMemory) {
        const dir = path.dirname(this.filePath);
        if (!fs.existsSync(dir)) {
          fs.mkdirSync(dir, { recursive: true });
        }
        this.saveToDisk();
      }
    }
    this.db.run('PRAGMA foreign_keys = ON;');
    this.createGeneration = randomUUID();
    this.unsavedChanges = false;
  }

  async disconnect(): Promise<void> {
    if (this.busy) {
      this.busy.abort();
      await this.busy.done;
    }
    if (this.db) {
      this.db.close();
      this.db = null;
    }
  }

  private ensureDb(): SqlJsDatabase {
    if (this.busy) throw Error('当前 SQLite 会话忙，请稍后重试。');
    if (!this.db) throw new Error('SQLite database is not connected.');
    return this.db;
  }

  private stamp() {
    const info = fs.lstatSync(this.filePath,{bigint:true});
    if (!info.isFile() || info.nlink !== 1n || fs.existsSync(this.filePath+'-wal') || fs.existsSync(this.filePath+'-journal')) {
      throw Error('请选择没有活动日志的独立 SQLite 文件。');
    }
    return [info.ino,info.mtimeNs,info.size].join('/');
  }

  private verifyFileStamp(): void {
    if (this.isMemory) return;
    try {
      if (this.fileStamp === this.stamp()) return;
    } catch { /* The file may have disappeared, become inaccessible or acquired a journal. */ }
    throw Error('SQLite 文件已更改或不可用，请重新连接。');
  }

  private saveToDisk(source = this.db): void {
    if (this.isMemory || this.readOnly || !this.db) return;
    if (source === this.db) this.unsavedChanges = true;
    requireStandalone(source!);
    const data = source!.export();
    source!.run('PRAGMA foreign_keys=ON');
    const temp = this.filePath+'.'+randomUUID()+'.tmp';
    try {
      fs.writeFileSync(temp,data,{flag:'wx',mode:0o600});
      if (this.fileStamp === undefined ? fs.existsSync(this.filePath) : this.stamp() !== this.fileStamp) {
        throw Error('SQLite 文件已在外部更改，未覆盖原文件，请重新连接。');
      }
      fs.renameSync(temp,this.filePath);
      try { this.fileStamp = this.stamp(); }
      catch { throw new SqliteSessionError('提交结果未知，请先核对目标表。'); }
      this.unsavedChanges = false;
    } finally { fs.rmSync(temp,{force:true}); }
  }

  private async exclusive<T>(parent: AbortSignal, work: (db: SqlJsDatabase, signal: AbortSignal) => Promise<T>) {
    const db = this.ensureDb();
    parent.throwIfAborted();
    const controller = new AbortController();
    const abort = () => controller.abort();
    parent.addEventListener('abort',abort,{once:true});
    const done = Promise.resolve().then(()=>work(db,controller.signal));
    this.busy = {abort,done:done.then(()=>{},()=>{})};
    try { return await done; }
    finally { this.busy=undefined; parent.removeEventListener('abort',abort); }
  }

  private streamRows: SqlRowStream = (req: SqliteStreamRequest, push, parent) => this.exclusive(parent, async (db, signal) => {
    assertReadOnlySql(req.sql,'sqlite');
    this.verifyFileStamp();
    requireUtf8(db);
    if (req.requireCommitted) {
      if (inTransaction(db)) throw new SqliteSessionError('传输前请先提交或回滚当前 SQLite 事务。');
      if (this.unsavedChanges) throw new SqliteSessionError('SQLite 存在未保存的更改，请核对源文件后重新连接。');
      requireStandalone(db);
    }
    const stmt = db.prepare(req.sql);
    try {
      verifyFields(stmt.getColumnNames(),req.fields);
      function *values() { while (stmt.step()) yield stmt.get(); }
      await consumeRows(values(),req.fields,push,signal);
    } finally { stmt.free(); }
    // A push can wait on network I/O. Recheck even after the last batch, before produce can commit.
    this.verifyFileStamp();
  });

  private checkStructureSession(db: SqlJsDatabase, database: string) {
    if (database !== 'main' && !(this.isMemory && database === ':memory:') &&
        database !== (this.isMemory ? 'memory' : path.basename(this.filePath))) {
      throw new SqliteSessionError('目标数据库不是当前 SQLite 主库。');
    }
    this.verifyFileStamp();
    requireStandalone(db);
    if (inTransaction(db)) throw new SqliteSessionError('请先提交或回滚当前 SQLite 事务。');
    if (this.unsavedChanges) throw new SqliteSessionError('SQLite 存在未保存的更改，请先核对文件。');
  }

  // sql.js export reopens a database. Never export a preview or a no-op, and publish
  // a modified copy only after all of the caller's verification and file checks pass.
  private async structureWork<T>(database: string, parent: AbortSignal,
    work: (current: () => SqlJsDatabase, write: (sql: string, args?: unknown[]) => number, signal: AbortSignal) => Promise<T>,
    discarded?:()=>void) {
    return this.exclusive(parent, async (original, signal) => {
      this.checkStructureSession(original, database);
      const SQL = await loadSqlJs();
      let db = original;
      let publishing = false;
      const write = (sql: string, args?: unknown[]) => {
        signal.throwIfAborted();
        if (this.readOnly) throw Error('只读连接不能修改表结构。');
        if (db === original) {
          this.verifyFileStamp();
          db = cloneDb(original, SQL);
          db.run('BEGIN IMMEDIATE');
        }
        const statement = db.prepare(sql, args);
        try { statement.step(); } finally { statement.free(); }
        return db.getRowsModified();
      };
      try {
        const result = await work(() => db, write, signal);
        signal.throwIfAborted();
        this.verifyFileStamp();
        if (db === original) return result;
        db.run('COMMIT');
        publishing = true;
        this.saveToDisk(db);
        this.db = db;
        try { original.close(); }
        catch { throw new SqliteSessionError('提交结果未知，请先核对目标表。'); }
        return result;
      } finally {
        if (db !== original && this.db !== db) {
          db.close();
          // saveToDisk can fail after replacing the file. Only signal a
          // discarded copy if publication had not even been attempted.
          if (!publishing) discarded?.();
        }
      }
    });
  }

  // Same-path atomic saves preserve the database identity for sibling plans.
  // Independent memory databases must never share an identity.
  private schemaStorage(): string {
    if (this.isMemory) return this.instanceId;
    try {
      const storage = fs.realpathSync.native(this.filePath);
      return process.platform === 'win32' ? storage.toLowerCase() : storage;
    } catch { throw Error('无法确认 SQLite 主库文件。'); }
  }

  private schemaCreate: SqlSchemaCreate = async (input, parent) => {
    const req = createRequest('sqlite', input, this.readOnly);
    return this.structureWork(req.database, parent, async (current, write, signal) => {
      signal.throwIfAborted();
      return createSqlite(req, this.schemaStorage(), this.createGeneration, current, write);
    });
  };

  private schemaCycle: SqlSchemaCycle = async (input, parent) => {
    const req=cycleRequest('sqlite',input,this.readOnly);
    let complete=0,discarded=false;
    try {
      return await this.structureWork(req.database,parent,async (current,write,signal)=>{
        signal.throwIfAborted();
        requireUtf8(current());
        return createSqliteCycle(req,this.schemaStorage(),this.createGeneration,current,write,signal,
          ()=>{complete++;});
      },()=>{discarded=true;});
    } catch (error) {
      if (discarded) return rolledBackCycle(req.members.length,complete);
      throw error;
    }
  };

  private schemaSession: SqlSchemaSession = async (input, work, parent) => {
    const req = schemaRequest('sqlite', input, this.readOnly);
    await this.structureWork(req.database, parent, async (current, write, signal) => {
      const storage = this.schemaStorage();
      const inspect = () => {
        this.verifyFileStamp();
        return inspectSqlite(current(), req.database, req.table, true, storage);
      };
      await withSchemaWork('sqlite', req, work, signal, {
        inspect: async () => inspect(),
        execute: async (sql, step) => {
          const { structure } = inspect();
          if (step.kind === 'index' && step.columns.some(name => !structure.columns.some(c => c.name === name))) {
            throw Error('索引列不存在。');
          }
          try { write(sql); } catch { throw Error('SQLite 结构变更失败，请核对列、索引和约束。'); }
        },
      });
    });
  };

  private deleteSelected: SqlVerifiedDelete = async (input, beforeCommit, parent) => {
    if (this.readOnly) throw Error('只读连接不能删除目标记录。');
    const req = deleteRequest(input, 'sqlite');
    let result:string|undefined;
    await this.structureWork(req.database, parent, async (current, write, signal) => {
      requireUtf8(current());
      const identity = replacementIdentity(current(), req, this.schemaStorage());
      const bind = (args: unknown[]) => args.map(v => typeof v === 'boolean' ? Number(v) : v);
      result=await deleteRows('sqlite', req, identity, async () => {
        signal.throwIfAborted();
        this.verifyFileStamp();
        await beforeCommit();
      }, signal, {
        async select(sql, args) {
          const stmt = current().prepare(sql, bind(args));
          try {
            const rows: unknown[][] = [];
            while (stmt.step()) rows.push(stmt.get());
            return rows;
          } finally { stmt.free(); }
        },
        async write(sql, args) {
          if (req.preview) throw Error('预览不能写入。');
          return write(sql, bind(args));
        },
      });
    });
    if (!result) throw Error('未收到删除核对回执。');
    return result;
  };

  private replaceTable: SqlVerifiedReplace = async (input, review, verified, parent) => {
    if (this.readOnly) throw Error('只读连接不能替换目标表。');
    const req = replaceRequest(input, 'sqlite');
    await this.structureWork(req.database, parent, async (current, write, signal) => {
      requireUtf8(current());
      const identity = replacementIdentity(current(), req, this.schemaStorage());
      checkReplacementValues(current(), req);
      const bind = (args: unknown[]) => args.map(v => typeof v === 'boolean' ? Number(v) : v);
      await replaceRows('sqlite', req, identity, review, () => {
        signal.throwIfAborted();
        this.verifyFileStamp();
        verified();
      }, signal, {
        async select(sql, args) {
          const stmt = current().prepare(sql, bind(args));
          try {
            const rows: unknown[][] = [];
            while (stmt.step()) rows.push(stmt.get());
            return rows;
          } finally { stmt.free(); }
        },
        async write(sql, args) {
          if (req.preview) throw Error('预览不能写入。');
          return write(sql, bind(args));
        },
      });
    });
  };

  private appendRows: SqlVerifiedAppend = (req,produce,parent) => this.exclusive(parent,async (original,signal) => {
    if (this.readOnly) throw Error('只读连接不能写入。');
    // sql.js export closes its database. Work in a private copy until both
    // the database commit and, for a file, the atomic rename have succeeded.
    const db = await writableCopy(original);
    try {
      db.run('BEGIN');
      const hooks=db.prepare("SELECT 1 FROM sqlite_master WHERE type='trigger' AND tbl_name=? COLLATE NOCASE LIMIT 1",[req.table]);
      try { if (hooks.step()) throw Error('不支持带触发器的目标表。'); }
      finally { hooks.free(); }
      const pk = db.exec('PRAGMA table_info('+quoteIdent(req.table,'sqlite')+')')[0];
      verifyFields((pk?.values ?? []).filter(r=>Number(r[5])>0).map(r=>String(r[1])).sort(),[...req.keys].sort());
      await produce(verifiedBatches('sqlite',req,async (sql,args) => {
        db.run(sql,args.map(v=>typeof v==='boolean' ? Number(v) : v));
        return db.getRowsModified();
      },async (sql,args) => {
        const stmt = db.prepare(sql,args.map(v=>typeof v==='boolean' ? Number(v) : v));
        const rows:unknown[][] = [];
        try { while (stmt.step()) rows.push(stmt.get()); }
        finally { stmt.free(); }
        return rows;
      },signal));
      signal.throwIfAborted();
      db.run('COMMIT');
      this.saveToDisk(db);
      this.db = db;
      original.close();
    } finally { if (this.db !== db) db.close(); }
  });

  private verifyMergeTable(db: SqlJsDatabase, req: BatchTable) {
    const exists = (sql: string) => {
      const stmt = db.prepare(sql, [req.table]);
      try { return stmt.step(); } finally { stmt.free(); }
    };
    if (!exists("SELECT 1 FROM main.sqlite_master WHERE type='table' AND name=? AND sql LIKE 'CREATE TABLE%'") ||
        exists("SELECT 1 FROM main.sqlite_master WHERE type='trigger' AND tbl_name=? COLLATE NOCASE")) {
      throw Error('仅支持没有触发器的 SQLite 基表。');
    }
    if ((req.mode === 'upsert' || req.mode === 'update') && exists(
      'SELECT 1 FROM main.sqlite_master t JOIN pragma_foreign_key_list(t.name) f ' +
      "WHERE t.type='table' AND f.[table]=? COLLATE NOCASE AND f.on_update IN ('CASCADE','SET NULL','SET DEFAULT')")) {
      throw Error('目标表存在级联更新，无法独立合并。');
    }
    const columns = db.exec('PRAGMA main.table_xinfo(' + quoteIdent(req.table, 'sqlite') + ')')[0]?.values ?? [];
    verifyFields(columns.filter(r => Number(r[5]) > 0).map(r => String(r[1])).sort(), [...req.keys].sort());
    if (columns.some(r => r[6] !== 0) || req.fields.some(k => !columns.some(r => r[1] === k))) {
      throw Error('目标字段已变化或存在生成列。');
    }
  }

  private batchRows: SqlVerifiedBatch = async (input, action, parent) => {
    if (this.readOnly || this.config.type!=='sqlite') throw Error('当前连接无法提交整批传输。');
    const tables = batchRequest(input, 'sqlite');
    const operation=batchOperation(action,tables.length);
    return this.exclusive(parent, async (original,signal)=>{
      this.checkStructureSession(original,tables[0].database);
      requireUtf8(original);
      const inspect=operation.action==='inspect';
      const db=inspect?original:await writableCopy(original);
      let readTransaction=false;
      try {
        db.run(inspect?'BEGIN':'BEGIN IMMEDIATE');
        readTransaction=inspect;
        this.verifyFileStamp();
        // DROP/CREATE can reuse a root page. sql.js export resets the copy's
        // schema cookie, so use the original under this same exclusive lease.
        const generation=original.exec('PRAGMA main.schema_version')[0]?.values[0]?.[0];
        if (!Number.isSafeInteger(generation)) throw Error('无法确认 SQLite 表结构版本。');
        const storage=this.schemaStorage();
        const revisions=tables.map(table=>{
          this.verifyMergeTable(db,table);
          return schemaDigest(inspectSqlite(db,table.database,table.table,true,storage).revision,generation);
        });
        const digest=batchDigest(tables,revisions,operation);
        signal.throwIfAborted();
        if (operation.action==='inspect') return digest;
        let modified=false;
        const bind = (args: unknown[]) => args.map(v => typeof v==='boolean' ? Number(v) : v);
        const decode = new TextDecoder('utf-8', {fatal:true, ignoreBOM:true});
        await writeBatch('sqlite',tables,operation,signal,table=>({
          async select(sql,args) {
            const stmt = db.prepare(sql,bind(args));
            try {
              const rows: unknown[][] = [];
              while (stmt.step()) {
                const row = stmt.get();
                rows.push(table.mode==='append' ? row : row.map(v=>typeof v==='string'
                  ? decode.decode(Buffer.from(v,'hex')) : v));
              }
              return rows;
            } finally { stmt.free(); }
          },
          async write(sql,args) {
            db.run(sql,bind(args));
            modified=true;
            return db.getRowsModified();
          },
        }));
        // Deferred constraints must also succeed before the host sees verification.
        const check = db.prepare('PRAGMA main.foreign_key_check');
        try { if (check.step()) throw Error('批次外键检查未通过。'); }
        finally { check.free(); }
        this.verifyFileStamp();
        signal.throwIfAborted();
        operation.verified();
        signal.throwIfAborted();
        if (modified) {
          db.run('COMMIT');
          this.saveToDisk(db);
          this.db=db;
          try { original.close(); }
          catch { throw new SqliteSessionError('提交结果未知，请先核对目标表。'); }
        }
        return digest;
      } finally {
        if (readTransaction) db.run('ROLLBACK');
        if (this.db!==db) db.close();
      }
    });
  };

  private mergeRows: SqlVerifiedMerge = async (input, produce, observe, parent) => {
    const req = mergeRequest(input, 'sqlite');
    return this.exclusive(parent, async (original, signal) => {
      if (this.readOnly) throw Error('只读连接不能合并。');
      this.verifyFileStamp();
      requireUtf8(original);
      if (req.preview) {
        requireStandalone(original);
        if (inTransaction(original)) throw new SqliteSessionError('请先结束当前 SQL 事务。');
      }
      const db = req.preview ? original : await writableCopy(original);
      try {
        if (!req.preview) db.run('BEGIN IMMEDIATE');
        this.verifyMergeTable(db, req);
        const decode = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
        const written = await mergeBatches('sqlite', req, produce, observe, signal, {
          async select(sql, args) {
            const stmt = db.prepare(sql, args.map(v => typeof v === 'boolean' ? Number(v) : v));
            const rows: unknown[][] = [];
            try {
              while (stmt.step()) rows.push(stmt.get().map(v => typeof v === 'string' ? decode.decode(Buffer.from(v, 'hex')) : v));
              return rows;
            } finally { stmt.free(); }
          },
          async write(sql, args) {
            if (req.preview) throw Error('预览不能写入。');
            db.run(sql, args.map(v => typeof v === 'boolean' ? Number(v) : v));
            return db.getRowsModified();
          },
        });
        signal.throwIfAborted();
        if (req.preview || !written) return;
        db.run('COMMIT');
        this.saveToDisk(db);
        this.db = db;
        original.close();
      } finally {
        // Dropping a private copy rolls back the entire table, including earlier batches.
        if (db !== original && this.db !== db) db.close();
      }
    });
  };

  private queryRows(sql: string): { columns: string[]; rows: Record<string, unknown>[] } {
    const db = this.ensureDb();
    const stmt = db.prepare(sql);
    const columns = uniqueLabels(stmt.getColumnNames());
    const rows: Record<string, unknown>[] = [];
    try {
      while (stmt.step()) {
        rows.push(namedRow(columns, stmt.get()));
      }
    } finally {
      stmt.free();
    }
    return { columns, rows };
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const start = performance.now();
    const { rows } = this.queryRows('SELECT sqlite_version() AS version');
    const version = String(rows[0]?.version ?? 'unknown');
    return { version: `SQLite ${version}`, latencyMs: Math.round(performance.now() - start) };
  }

  private get databaseName() {
    return this.isMemory ? 'memory' : path.basename(this.filePath);
  }

  private catalogSearch: SqlCatalogSearch = async (input, parent) => {
    const req = catalogRequest('sqlite', input, this.databaseName);
    return this.exclusive(parent, async (db, signal) => {
      this.verifyFileStamp();
      const result = await sqliteCatalog(db, this.databaseName, req, signal);
      this.verifyFileStamp();
      return result;
    });
  };

  async getSchemaTree(): Promise<DatabaseTree> {
    const dbName = this.databaseName;
    const { rows } = this.queryRows('SELECT name, type FROM main.sqlite_schema WHERE ' + visibleObjects + ' ORDER BY name');

    const tables: TableMeta[] = [];
    const views: TableMeta[] = [];

    for (const r of rows) {
      const name = String(r.name);
      const type = String(r.type) === 'view' ? 'view' : 'table';
      if (type === 'view') {
        views.push({ name, type });
      } else {
        tables.push({ name, type });
      }
    }

    return {
      databases: [
        {
          name: dbName,
          tables,
          views,
        },
      ],
    };
  }

  async getTableStructure(database: string, table: string): Promise<TableStructure> {
    const db = this.ensureDb();
    this.verifyFileStamp();
    return inspectSqlite(db, database, table, false).structure;
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const start = performance.now();
    const qTable = 'main.' + quoteIdent(req.table, 'sqlite');
    const structure = await this.getTableStructure(req.database, req.table);

    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'sqlite')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : '';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${qTable}${whereSql}${orderSql} LIMIT ${req.pageSize} OFFSET ${offset}`;
    if (this.readOnly) assertReadOnlySql(dataSql,'sqlite');

    const countRes = this.queryRows(`SELECT COUNT(*) AS total FROM ${qTable}${whereSql}`);
    const totalRows = Number(countRes.rows[0]?.total ?? 0);
    const dataRes = this.queryRows(dataSql);

    return {
      columns: structure.columns,
      rows: dataRes.rows,
      totalRows,
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      executedSql: dataSql,
    };
  }

  // An unreviewed statement can replace a just-created parent and reuse its
  // root page. Expire its receipt before attempting any SQL not proven read-only,
  // including partial scripts, commented DDL and WITH ... RETURNING.
  private checkSqlForWrite(sql: string): boolean {
    try {
      assertReadOnlySql(sql,'sqlite');
      return false;
    }
    catch {
      if (this.readOnly) throw Error('只读模式 (read-only) 禁止执行该语句。');
      this.createGeneration = randomUUID();
      return true;
    }
  }

  private executeBound = async (sql: string, input: BoundValue[], _database?: string,
    signal = new AbortController().signal): Promise<QueryExecutionResponse> => {
    const { values, command } = validateBoundSql(sql, input, 'sqlite');
    const start = performance.now();
    let cancelled = signal.aborted;
    try {
      const result = await this.exclusive(signal, async (original, task) => {
        let db = original;
        try {
          task.throwIfAborted();
          this.checkSqlForWrite(sql);
          // WITH may end in DML, including RETURNING. Stage all potential writes
          // until iteration, cancellation checks and atomic persistence succeed.
          if (!this.readOnly && command !== 'SELECT' && command !== 'EXPLAIN') {
            db = await writableCopy(original);
          }
          task.throwIfAborted();
          const stmt = db.prepare(sql, values.map(v => typeof v === 'boolean' ? Number(v) : v));
          const rows: Record<string, unknown>[] = [];
          let labels: string[];
          try {
            labels = uniqueLabels(stmt.getColumnNames());
            while (stmt.step()) {
              rows.push(namedRow(labels, stmt.get()));
              if (rows.length % 256 === 0) {
                await new Promise<void>(resolve => setImmediate(resolve));
                task.throwIfAborted();
              }
            }
          } finally { stmt.free(); }
          task.throwIfAborted();
          const affectedRows = labels.length ? undefined : db.getRowsModified();
          if (db !== original) {
            this.saveToDisk(db);
            this.db = db;
            original.close();
          }
          return { sql, columns: labels.map(name => ({ name })), rows, rowCount: rows.length, affectedRows,
            durationMs: Math.round(performance.now() - start) };
        } finally {
          cancelled = task.aborted;
          if (db !== original && this.db !== db) db.close();
        }
      });
      return { results: [result], hasError: false, totalDurationMs: result.durationMs };
    } catch (err) {
      const durationMs = Math.round(performance.now() - start);
      return { results: [{ sql, columns: [], rows: [], rowCount: 0, cancelled, durationMs,
        error: cancelled ? '已取消查询。' : err instanceof SqliteSessionError ? err.message : boundError }],
        hasError: true, totalDurationMs: durationMs };
    }
  };

  async executeQuery(sql: string): Promise<QueryExecutionResponse> {
    const db = this.ensureDb();
    const statements = splitSqlStatements(sql);
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;
    let shouldPersist = false;

    for (const stmtSql of statements) {
      const start = performance.now();
      try {
        // Column count and the first SQL keyword both miss writes with RETURNING.
        const isWrite = this.checkSqlForWrite(stmtSql);

        const stmt = db.prepare(stmtSql);
        const cols = uniqueLabels(stmt.getColumnNames());
        const rows: Record<string, unknown>[] = [];
        try {
          while (stmt.step()) {
            rows.push(namedRow(cols, stmt.get()));
          }
        } finally {
          stmt.free();
        }

        const durationMs = Math.round(performance.now() - start);
        if (cols.length > 0) {
          results.push({
            sql: stmtSql,
            columns: cols.map((name) => ({ name })),
            rows,
            rowCount: rows.length,
            durationMs,
            message: `${rows.length} rows returned`,
          });
        } else {
          const affected = db.getRowsModified();
          shouldPersist = true;
          results.push({
            sql: stmtSql,
            columns: [],
            rows: [],
            rowCount: 0,
            affectedRows: affected,
            durationMs,
            message: `Query OK (${affected} rows affected)`,
          });
        }
        if (isWrite) shouldPersist = true;
      } catch (err) {
        hasError = true;
        results.push({
          sql: stmtSql,
          columns: [],
          rows: [],
          rowCount: 0,
          durationMs: Math.round(performance.now() - start),
          error: err instanceof Error ? err.message : String(err),
        });
        break;
      }
    }

    // Earlier statements can have succeeded in memory before a later error suppresses saveToDisk().
    if (shouldPersist && hasError && !this.isMemory && !this.readOnly) this.unsavedChanges = true;
    if (shouldPersist && !hasError && !this.isMemory && !this.readOnly && !inTransaction(db)) {
      try { this.saveToDisk(); }
      catch (err) {
        if (!(err instanceof SqliteSessionError)) throw err;
        hasError = true;
        results[results.length - 1].error = 'SQL 已在内存中执行，未写入文件。' + err.message;
      }
    }

    return {
      results,
      totalDurationMs: Math.round(performance.now() - totalStart),
      hasError,
    };
  }

  async applyMutations(req: ApplyMutationsRequest): Promise<ApplyMutationsResult> {
    if (this.readOnly) {
      return {
        success: false,
        executedStatements: [],
        affectedRows: 0,
        error: 'Connection is in read-only mode.',
      };
    }
    const db = this.ensureDb();
    let commands;
    try { commands = compileBatch(req, 'sqlite'); } catch (err) { return failedBatch(err); }
    const statements: string[] = [];
    let affectedRows = 0;

    try {
      writeTransaction(db, () => {
        for (const [index, command] of commands.entries()) {
          db.run(command.sql, command.args);
          statements.push(command.sql);
          affectedRows += expectOne(db.getRowsModified(), index);
        }
      });
      this.saveToDisk();
      return { success: true, executedStatements: statements, affectedRows };
    } catch (err) {
      return {
        success: false,
        executedStatements: statements,
        affectedRows: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  previewDDL(req: DDLChangeRequest): string[] {
    const db = this.ensureDb();
    this.verifyFileStamp();
    if (req.schema !== undefined) throw Error('SQLite 仅支持主库表结构变更。');
    verifyIndexOwners(db, req.table, (req.indexes ?? []).filter(i => i.status === 'deleted').map(i => i.name));
    if (!req.isNewTable) {
      inspectSqlite(db, req.database, req.table);
      const modified = req.columns.filter(c => c.status === 'modified');
      if (modified.length) {
        const info = this.queryRows('PRAGMA main.table_xinfo(' + quoteIdent(req.table, 'sqlite') + ')');
        const master = this.queryRows("SELECT sql FROM main.sqlite_master WHERE type='table' AND name='" + req.table.replace(/'/g, "''") + "'");
        const auto = /\bAUTOINCREMENT\b/i.test(String(master.rows[0]?.sql ?? ''));
        for (const col of modified) {
          const old = info.rows.find(r => r.name === (col.originalName || col.name));
          if (!old || col.name === old.name || String(old.type || 'TEXT') !== col.type ||
              (Number(old.notnull) === 0) !== col.nullable || (Number(old.pk) > 0) !== col.primaryKey ||
              (old.dflt_value ?? null) !== col.defaultValue || col.comment ||
              (auto && Number(old.pk) > 0) !== !!col.autoIncrement) {
            throw Error('SQLite 修改已有字段定义需要重建表，请先备份并在 SQL 编辑器中执行。');
          }
        }
      }
    }
    return buildDDLStatements({
      dialect: 'sqlite',
      database: req.database,
      table: req.table,
      isNewTable: req.isNewTable,
      columns: req.columns,
      indexes: req.indexes,
    }).map(sql => {
      // The pinned SDK does not qualify SQLite names. Qualify the DDL object,
      // including the index name (and never the table after ON) for CREATE INDEX.
      const prefix = /^(CREATE TABLE |ALTER TABLE |CREATE (?:UNIQUE )?INDEX |DROP INDEX IF EXISTS )/;
      if (!prefix.test(sql) || splitSqlStatements(sql).length !== 1) throw Error('无效的 SQLite 结构语句。');
      return sql.replace(prefix, '$1main.');
    });
  }

  async applyDDL(
    req: DDLChangeRequest
  ): Promise<{ success: boolean; statements: string[]; error?: string }> {
    if (this.readOnly) {
      return { success: false, statements: [], error: 'Connection is in read-only mode.' };
    }
    let statements;
    try { statements = this.previewDDL(req); }
    catch (err) { return { success: false, statements: [], error: err instanceof Error ? err.message : String(err) }; }
    if (statements.length === 0) {
      return { success: false, statements: [], error: '没有可执行的结构变更。' };
    }

    try {
      await this.structureWork(req.database, new AbortController().signal, async (_current, write) => {
        this.createGeneration = randomUUID();
        for (const s of statements) write(s);
      });
      return { success: true, statements };
    } catch (err) {
      return {
        success: false,
        statements,
        error: err instanceof SqliteSessionError ? err.message : 'SQLite 结构变更未保存，请核对目标表和文件。',
      };
    }
  }

  async getAllRows(_database: string, table: string): Promise<Record<string, unknown>[]> {
    const { rows } = this.queryRows(`SELECT * FROM ${quoteIdent(table, 'sqlite')}`);
    return rows;
  }
}
