import {
  READ_ONLY_ERROR,
  assertReadOnlySql,
  buildDDLStatements,
  buildTlsOptions,
  qualifyTable,
  quoteIdent,
  splitSqlStatements,
  type ApplyMutationsRequest,
  type ApplyMutationsResult,
  type ColumnMeta,
  type ConnectionConfig,
  type DDLChangeRequest,
  type DatabaseTree,
  type ForeignKeyMeta,
  type IndexMeta,
  type QueryExecutionResponse,
  type QueryResultSet,
  type SqlAdapter,
  type TableDataRequest,
  type TableDataResponse,
  type TableMeta,
  type TableStructure,
} from '../../sdk/driver';
import { compileBatch, expectOne, failedBatch, namedRow, uniqueLabels } from '../sqlGrid';
import { ManualSessions } from '../manualTransaction';
import { boundError, validateBoundSql, type BoundValue } from '../boundSql';
import { createConnection } from 'mysql2';
import { consumeRows, verifiedBatches, verifyFields, withCancellation, type SqlRowStream, type SqlVerifiedAppend } from '../tableStream';
import type { SqlAppendRequest, SqlVerifiedMerge } from '../tableStream';
import { mergeBatches, mergeRequest } from '../verifiedMerge';
import { batchDigest, batchOperation, batchRequest, writeBatch, type BatchOperation, type BatchTable, type SqlVerifiedBatch } from '../verifiedBatch';
import { replaceRequest, replaceRows, type SqlVerifiedReplace } from '../verifiedReplace';
import { deleteRequest, deleteRows, type SqlVerifiedDelete } from '../verifiedDelete';
import { schemaRequest, type SqlSchemaSession } from '../schemaSession';
import { mysqlBatchIdentity, mysqlReplacementIdentity, mysqlSchemaSession } from './schemaSession';
import { createRequest, type SqlSchemaCreate } from '../schemaCreate';
import { cycleRequest, type SqlSchemaCycle } from '../schemaCycle';
import { mysqlSchemaCreate, mysqlSchemaCycle } from './schemaCreate';
import { catalogRequest, type SqlCatalogSearch } from '../catalogSearch';
import { mysqlCatalog, mysqlRoutines } from './catalog';
import { routineRequest, type SqlRoutines } from '../routines';
import net from 'node:net';
import mysql, { type Pool, type PoolOptions, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';

export type { RowDataPacket } from 'mysql2/promise';

type TargetJob =
  | { kind: 'batch'; tables: BatchTable[]; operation: BatchOperation; done:(digest:string)=>void }
  | { kind: 'append'; req: SqlAppendRequest; produce: Parameters<SqlVerifiedAppend>[1] }
  | { kind: 'merge'; req: Parameters<SqlVerifiedMerge>[0]; produce: Parameters<SqlVerifiedMerge>[1];
      observe: Parameters<SqlVerifiedMerge>[2] }
  | { kind:'delete'; req:ReturnType<typeof deleteRequest>; beforeCommit:Parameters<SqlVerifiedDelete>[1]; done:(id:string)=>void }
  | { kind: 'replace'; req: Parameters<SqlVerifiedReplace>[0]; review: Parameters<SqlVerifiedReplace>[1];
      verified: Parameters<SqlVerifiedReplace>[2] };

const SYSTEM_MYSQL_DBS = new Set([
  'information_schema',
  'performance_schema',
  'mysql',
  'sys',
]);

export class MysqlAdapter implements SqlAdapter {
  readonly capabilities: Readonly<Record<string, unknown>>;
  private readonly manual = new ManualSessions();
  readonly kind = 'sql' as const;
  private pool: Pool | null = null;
  private controlOptions?: mysql.ConnectionOptions;
  private readonly running = new Set<AbortController>();
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
    this.capabilities = {
      'sql.safe-mutations': true, 'sql.cancel-query': true,
      'sql.bound-query': (sql: string, values: BoundValue[], database?: string, signal?: AbortSignal) =>
        this.runQuery(sql, database, signal, { values }),
      'sql.stream-rows': this.streamRows,
      ...(config.type === 'mysql' && { 'sql.schema-session': this.schemaSession, 'sql.schema-create': this.schemaCreate,
        'sql.catalog-search': this.catalogSearch, 'sql.routines': this.routines }),
      ...(!this.readOnly && { 'sql.verified-append': this.appendRows }),
      ...(!this.readOnly && config.type === 'mysql' && { 'sql.verified-merge': this.mergeRows,
        'sql.schema-cycle': this.schemaCycle,
        'sql.verified-replace': this.replaceTable, 'sql.verified-delete': this.deleteSelected, 'sql.verified-batch': this.batchRows }),
      ...(!this.readOnly && { 'sql.manual-transaction': (database?: string) => this.startTransaction(database) }),
    };
  }

  async connect(signal?: AbortSignal): Promise<void> {
    signal?.throwIfAborted();
    let tcpConnected=false, receivedGreeting=false;
    const sockets=new Set<net.Socket>();
    const cancel=()=>{for(const socket of sockets)socket.destroy(Object.assign(new Error('Connection cancelled'),{code:'CONNECT_TIMEOUT'}));};
    const sslOpts = buildTlsOptions(this.config.ssl);
    const poolOpts: PoolOptions = {
      // TLS must check the database name even when the socket uses a local forwarding port.
      host: this.config.host || this.effectiveHost,
      stream: () => {
        const socket=net.createConnection({host:this.effectiveHost,port:this.effectivePort || 3306});
        sockets.add(socket);
        socket.setNoDelay(true);
        socket.once('connect',()=>{tcpConnected=true; socket.setKeepAlive(true);});
        socket.once('data',()=>{receivedGreeting=true;});
        socket.once('close',()=>sockets.delete(socket));
        return socket;
      },
      port: this.effectivePort || 3306,
      user: this.config.username || 'root',
      password: this.config.password || '',
      database: this.config.database || undefined,
      connectTimeout: this.config.connectionTimeoutMs || 15000,
      waitForConnections: true,
      connectionLimit: 6,
      dateStrings: true,
      supportBigNumbers: true,
      ...(sslOpts ? { ssl: { ...sslOpts, verifyIdentity:this.config.ssl.rejectUnauthorized } } : {}),
    };
    const {connectionLimit,waitForConnections,...control}=poolOpts;
    this.controlOptions={...control,connectTimeout:3000};
    this.pool = mysql.createPool(poolOpts);
    const timer=setTimeout(cancel,this.config.connectionTimeoutMs || 15000);
    signal?.addEventListener('abort',cancel,{once:true});
    try {
      const conn = await this.pool.getConnection();
      conn.release();
      this.manual.enable();
    } catch(error) {
      if(error instanceof Error) Object.assign(error,{tcpConnected,receivedGreeting});
      throw error;
    } finally {
      clearTimeout(timer);
      signal?.removeEventListener('abort',cancel);
    }
  }

  async disconnect(): Promise<void> {
    await this.manual.disconnect();
    if (this.pool) {
      for(const task of this.running) task.abort();
      await this.pool.end();
      this.pool = null;
    }
  }

  protected ensurePool(): Pool {
    if (!this.pool) throw new Error('MySQL connection is not active.');
    return this.pool;
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const pool = this.ensurePool();
    const start = performance.now();
    const [rows] = await pool.query<RowDataPacket[]>({sql:'SELECT VERSION() AS version', timeout: this.config.connectionTimeoutMs || 15000});
    const version = String(rows[0]?.version ?? 'MySQL');
    return { version: `MySQL ${version}`, latencyMs: Math.round(performance.now() - start) };
  }

  private routines: SqlRoutines = (input, parent) => withCancellation(this.running, parent, async signal => {
    this.ensurePool();
    if (!this.controlOptions || this.config.type !== 'mysql') throw Error('请先连接 MySQL。');
    const req = routineRequest(input, false, this.controlOptions.database);
    if (!this.controlOptions.database && SYSTEM_MYSQL_DBS.has(req.database.toLowerCase())) {
      throw Error('目录查询超出当前连接的数据库范围。');
    }
    return mysqlRoutines(req, signal, this.controlOptions);
  });

  private catalogSearch: SqlCatalogSearch = (input, parent) => withCancellation(this.running, parent, async signal => {
    this.ensurePool();
    if (!this.controlOptions || this.config.type !== 'mysql') throw Error('当前连接不支持目录查询。');
    const req = catalogRequest('mysql', input, this.controlOptions.database);
    if (!this.controlOptions.database && req.action !== 'databases' && SYSTEM_MYSQL_DBS.has(req.database.toLowerCase())) {
      throw Error('目录查询超出当前连接的数据库范围。');
    }
    return mysqlCatalog(req, signal, this.controlOptions);
  });

  async getSchemaTree(): Promise<DatabaseTree> {
    const pool = this.ensurePool();
    let dbNames: string[] = [];

    if (this.config.database) {
      dbNames = [this.config.database];
    } else {
      const [dbRows] = await pool.query<RowDataPacket[]>('SHOW DATABASES');
      dbNames = dbRows
        .map((r) => String(Object.values(r)[0]))
        .filter((name) => !SYSTEM_MYSQL_DBS.has(name.toLowerCase()));
    }

    const databases: DatabaseTree['databases'] = [];
    for (const dbName of dbNames) {
      const [tableRows] = await pool.query<RowDataPacket[]>(
        `SELECT TABLE_NAME, TABLE_TYPE, TABLE_ROWS, TABLE_COMMENT
         FROM information_schema.TABLES
         WHERE TABLE_SCHEMA = ?
         ORDER BY TABLE_NAME ASC`,
        [dbName]
      );
      const tables: TableMeta[] = [];
      const views: TableMeta[] = [];
      for (const row of tableRows) {
        const meta: TableMeta = {
          name: String(row.TABLE_NAME),
          type: String(row.TABLE_TYPE).includes('VIEW') ? 'view' : 'table',
          rowCount: row.TABLE_ROWS !== null && row.TABLE_ROWS !== undefined ? Number(row.TABLE_ROWS) : undefined,
          comment: row.TABLE_COMMENT ? String(row.TABLE_COMMENT) : undefined,
        };
        if (meta.type === 'view') views.push(meta);
        else tables.push(meta);
      }
      databases.push({ name: dbName, tables, views });
    }

    return { databases };
  }

  async getTableStructure(database: string, table: string): Promise<TableStructure> {
    const pool = this.ensurePool();
    const [colRows] = await pool.query<RowDataPacket[]>(
      `SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT
       FROM information_schema.COLUMNS
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?
       ORDER BY ORDINAL_POSITION ASC`,
      [database, table]
    );

    const columns: ColumnMeta[] = colRows.map((r) => ({
      name: String(r.COLUMN_NAME),
      type: String(r.COLUMN_TYPE),
      nullable: String(r.IS_NULLABLE) === 'YES',
      defaultValue: r.COLUMN_DEFAULT === null || r.COLUMN_DEFAULT === undefined ? null : String(r.COLUMN_DEFAULT),
      primaryKey: false,
      autoIncrement: String(r.EXTRA || '').toLowerCase().includes('auto_increment'),
      comment: r.COLUMN_COMMENT ? String(r.COLUMN_COMMENT) : undefined,
    }));

    const indexesMap = new Map<string, IndexMeta>();
    try {
      const [idxRows] = await pool.query<RowDataPacket[]>(
        `SHOW INDEX FROM ${qualifyTable(table, 'mysql', database)}`
      );
      for (const r of idxRows) {
        const keyName = String(r.Key_name);
        const existing = indexesMap.get(keyName);
        if (existing) {
          existing.columns.push(String(r.Column_name));
        } else {
          indexesMap.set(keyName, {
            name: keyName,
            columns: [String(r.Column_name)],
            unique: Number(r.Non_unique) === 0,
            primary: keyName === 'PRIMARY',
            type: r.Index_type ? String(r.Index_type) : undefined,
          });
        }
      }
    } catch {
      // Views may not support SHOW INDEX
      indexesMap.clear();
    }
    const primary = new Set(indexesMap.get('PRIMARY')?.columns);
    for (const col of columns) col.primaryKey = primary.has(col.name);

    const [fkRows] = await pool.query<RowDataPacket[]>(
      `SELECT CONSTRAINT_NAME, COLUMN_NAME, REFERENCED_TABLE_SCHEMA, REFERENCED_TABLE_NAME, REFERENCED_COLUMN_NAME
       FROM information_schema.KEY_COLUMN_USAGE
       WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ? AND REFERENCED_TABLE_NAME IS NOT NULL`,
      [database, table]
    );

    const foreignKeys: ForeignKeyMeta[] = fkRows.map((r) => ({
      name: String(r.CONSTRAINT_NAME),
      column: String(r.COLUMN_NAME),
      referencedSchema: String(r.REFERENCED_TABLE_SCHEMA),
      referencedTable: String(r.REFERENCED_TABLE_NAME),
      referencedColumn: String(r.REFERENCED_COLUMN_NAME),
    }));

    let ddl = '';
    try {
      const [ddlRows] = await pool.query<RowDataPacket[]>(
        `SHOW CREATE TABLE ${qualifyTable(table, 'mysql', database)}`
      );
      ddl = String(ddlRows[0]?.['Create Table'] ?? ddlRows[0]?.['Create View'] ?? '');
      if (ddl && !ddl.endsWith(';')) ddl += ';';
    } catch {
      ddl = `-- Could not retrieve DDL for ${database}.${table}`;
    }

    return {
      database,
      table,
      columns,
      indexes: Array.from(indexesMap.values()),
      foreignKeys,
      ddl,
    };
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const pool = this.ensurePool();
    const start = performance.now();
    const target = qualifyTable(req.table, 'mysql', req.database);
    const structure = await this.getTableStructure(req.database, req.table);

    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'mysql')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : '';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${target}${whereSql}${orderSql} LIMIT ${req.pageSize} OFFSET ${offset}`;

    if (this.readOnly) assertReadOnlySql(dataSql,'mysql');
    const [countRows] = await pool.query<RowDataPacket[]>(
      `SELECT COUNT(*) AS total FROM ${target}${whereSql}`
    );
    const totalRows = Number(countRows[0]?.total ?? 0);
    const [rows] = await pool.query<RowDataPacket[]>(dataSql);

    return {
      columns: structure.columns,
      rows: rows as Record<string, unknown>[],
      totalRows,
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      executedSql: dataSql,
    };
  }

  private streamRows: SqlRowStream = (req,push,parent) => withCancellation(this.running,parent,async signal => {
    this.ensurePool();
    assertReadOnlySql(req.sql,'mysql');
    const db = createConnection({ ...this.controlOptions, database:req.database, rowsAsArray:true,
      multipleStatements:false, jsonStrings:true });
    const cancel = () => db.destroy();
    signal.addEventListener('abort', cancel, {once:true});
    try {
      const query = db.query(req.sql);
      let fields: string[] = [];
      query.on('fields', cols => { fields = Array.isArray(cols) ? cols.map(c => c.name) : []; });
      const rows = query.stream({highWaterMark:16});
      // mysql2 reports handshake and idle failures on the connection itself.
      // Forward these into the iterator, including errors before the first row.
      db.on('error',error => { rows.destroy(error); });
      db.on('end',()=>{ if (!rows.readableEnded) rows.destroy(Error('来源会话意外断开。')); });
      const stop = () => rows.destroy(new Error('已取消读取。'));
      signal.addEventListener('abort',stop,{once:true});
      try {
        await consumeRows(rows,req.fields,async batch => {
          verifyFields(fields,req.fields);
          await push(batch);
        },signal);
        verifyFields(fields,req.fields);
      } finally { signal.removeEventListener('abort',stop); }
    } finally {
      signal.removeEventListener('abort',cancel);
      db.destroy();
    }
  });

  private schemaCreate: SqlSchemaCreate = async (input,parent) => {
    const req=createRequest('mysql',input,this.readOnly);
    this.ensurePool();
    const options=this.controlOptions;
    if (this.config.type!=='mysql' || !options || (options.database && options.database!==req.database)) {
      throw Error('当前连接不支持该数据库的建表操作。');
    }
    return withCancellation(this.running,parent,signal=>mysqlSchemaCreate(options,req,signal));
  };

  private schemaCycle: SqlSchemaCycle = async (input,parent) => {
    const req=cycleRequest('mysql',input,this.readOnly);
    this.ensurePool();
    const options=this.controlOptions;
    if(this.config.type!=='mysql' || !options || (options.database && options.database!==req.database)) {
      throw Error('当前连接不支持该数据库的循环外键部署。');
    }
    return withCancellation(this.running,parent,signal=>mysqlSchemaCycle(options,req,signal));
  };

  private schemaSession: SqlSchemaSession = async (input, work, parent) => {
    const req = schemaRequest('mysql', input, this.readOnly);
    this.ensurePool();
    if (this.config.type !== 'mysql' || !this.controlOptions) throw Error('当前连接不支持结构部署。');
    const options = this.controlOptions;
    await withCancellation(this.running, parent, signal => mysqlSchemaSession(options, req, work, signal));
  };

  private appendRows: SqlVerifiedAppend = (req, produce, parent) =>
    this.transferTarget({ kind: 'append', req, produce }, parent);

  private deleteSelected: SqlVerifiedDelete = async (input, beforeCommit, parent) => {
    const req = deleteRequest(input, 'mysql');
    if (this.readOnly || this.config.type !== 'mysql' || !this.controlOptions ||
        (this.config.database && this.config.database !== req.database)) {
      throw Error('请选择当前可写连接对应的数据库。');
    }
    schemaRequest('mysql', { database: req.database, table: req.table, write: true }, this.readOnly);
    let result:string|undefined;
    await this.transferTarget({kind:'delete',req,beforeCommit,done:identity=>{result=identity}},parent);
    if (!result) throw Error('未收到删除核对回执。');
    return result;
  };

  private replaceTable: SqlVerifiedReplace = async (input, review, verified, parent) => {
    const req = replaceRequest(input, 'mysql');
    if (this.readOnly || this.config.type !== 'mysql' || !this.controlOptions ||
        (this.config.database && this.config.database !== req.database)) {
      throw Error('请选择当前可写连接对应的数据库。');
    }
    schemaRequest('mysql', { database: req.database, table: req.table, write: true }, this.readOnly);
    await this.transferTarget({ kind: 'replace', req, review, verified }, parent);
  };

  private mergeRows: SqlVerifiedMerge = async (input, produce, observe, parent) => {
    if (this.config.type !== 'mysql') throw Error('当前连接不能合并。');
    const req = mergeRequest(input, 'mysql');
    await this.transferTarget({ kind: 'merge', req, produce, observe }, parent);
  };

  private batchRows: SqlVerifiedBatch = async (input, action, parent) => {
    if (this.readOnly || this.config.type!=='mysql' || !this.controlOptions) throw Error('当前连接无法提交整批传输。');
    const tables=batchRequest(input,'mysql');
    const operation=batchOperation(action,tables.length);
    if (SYSTEM_MYSQL_DBS.has(tables[0].database.toLowerCase())) throw Error('不能写入系统目录。');
    let result:string|undefined;
    await this.transferTarget({kind:'batch',tables,operation,done:digest=>{result=digest;}},parent);
    if (!result) throw Error('未获取目标表结构版本。');
    return result;
  };

  private async verifyTransferTable(db:mysql.Connection, req:SqlAppendRequest, kind:TargetJob['kind']) {
    const target = qualifyTable(req.table,'mysql',req.database);
    const [meta] = await db.execute<RowDataPacket[]>(
      'SELECT ENGINE, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?',
      [req.database,req.table]);
    if (meta.length !== 1 || meta[0].ENGINE !== 'InnoDB' || meta[0].TABLE_TYPE !== 'BASE TABLE') {
      throw Error('仅支持 InnoDB 基表。');
    }
    const updating = 'mode' in req && (req.mode==='update' || req.mode==='upsert');
    await this.verifyNoTriggers(db, req, kind==='delete' || kind==='replace' || (kind==='batch' && updating));
    if (kind==='merge' || kind==='batch') await this.verifyMergeTarget(db, req, updating);
    const [indexes] = await db.query<RowDataPacket[]>('SHOW INDEX FROM '+target);
    const primary = indexes.filter(r => r.Key_name === 'PRIMARY');
    if (kind !== 'append' && primary.some(r => !r.Column_name || r.Sub_part != null)) throw Error('不支持前缀或表达式主键。');
    verifyFields(primary.map(r => String(r.Column_name)).sort(),[...req.keys].sort());
  }

  private transferTarget(job: TargetJob, parent: AbortSignal) {
    return withCancellation(this.running, parent, signal => this.runTransfer(job, signal));
  }

  private async runTransfer(job: TargetJob, signal: AbortSignal) {
    const req = job.kind==='batch' ? job.tables[0] : job.req;
    const preview = job.kind==='batch' ? job.operation.action==='inspect' :
      (job.kind==='merge' || job.kind==='delete' || job.kind==='replace') && job.req.preview;
    this.ensurePool();
    if (this.readOnly) throw Error('只读连接不能写入。');
    const db = await mysql.createConnection({...this.controlOptions, database:req.database, multipleStatements:false,jsonStrings:true});
    let lost = false;
    db.on('error',()=>{lost=true;});
    db.on('end',()=>{lost=true;});
    const cancel = () => db.destroy();
    signal.addEventListener('abort',cancel,{once:true});
    try {
      signal.throwIfAborted();
      if (job.kind==='delete' || job.kind === 'replace' || job.kind==='batch') {
        await db.query('SET SESSION lock_wait_timeout=10, innodb_lock_wait_timeout=10');
        await db.query('SET SESSION TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      } else if (job.kind === 'merge' && !preview) await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      if (preview) await db.query('START TRANSACTION READ ONLY');
      else await db.beginTransaction();
      const ordered = job.kind==='batch' ? [...job.tables].sort((a,b)=>a.table<b.table?-1:a.table>b.table?1:0) : [req];
      // Acquire all metadata locks before taking the first catalog snapshot.
      for (const table of ordered) {
        signal.throwIfAborted();
        const target = qualifyTable(table.table,'mysql',table.database);
        await db.query('SELECT 1 FROM '+target+' LIMIT 0' +
          ((job.kind==='delete' || job.kind==='replace' || job.kind==='batch') && !preview ? ' FOR UPDATE' : ''));
      }
      for (const table of ordered) await this.verifyTransferTable(db,table,job.kind);
      const write: Parameters<typeof verifiedBatches>[2] = async (sql,args) => {
        if (preview) throw Error('预览不能写入。');
        const [res] = await db.execute<ResultSetHeader>({sql,timeout:30000},args);
        if (res.warningStatus || !(res.serverStatus & 1)) throw Error('服务端返回警告或事务已结束。');
        return res.affectedRows;
      };
      const select: Parameters<typeof verifiedBatches>[3] = async (sql,args) => {
        const [rows] = await db.execute<RowDataPacket[][]>({sql,rowsAsArray:true,timeout:30000},args);
        return rows;
      };
      if (job.kind==='batch') {
        const revisions:string[]=[];
        for (const table of ordered) revisions.push(await mysqlBatchIdentity(db,table));
        const digest=batchDigest(job.tables,revisions,job.operation);
        if (job.operation.action==='apply') {
          await writeBatch('mysql',job.tables,job.operation,signal,()=>({write,select}));
          if (lost) throw Error('目标会话意外断开。');
          signal.throwIfAborted();
          job.operation.verified();
        }
        job.done(digest);
      } else if (job.kind === 'delete') {
        const id=await mysqlReplacementIdentity(db,job.req,true);
        job.done(await deleteRows('mysql',job.req,id,job.beforeCommit,signal,{select,write}));
      } else if (job.kind === 'replace') {
        const identity = await mysqlReplacementIdentity(db, job.req);
        await replaceRows('mysql', job.req, identity, job.review, job.verified, signal, { write, select });
      } else if (job.kind === 'merge') {
        await mergeBatches('mysql', job.req, job.produce, job.observe, signal, { write, select });
      } else await job.produce(verifiedBatches('mysql', req, write, select, signal));
      signal.throwIfAborted();
      if (lost) throw Error('目标会话意外断开。');
      signal.removeEventListener('abort',cancel);
      if (preview) { await db.rollback(); return; }
      try { await db.query({sql:'COMMIT',timeout:15000}); }
      catch { throw Error('提交结果未知，请先核对目标表。'); }
    } catch (error) {
      if (!signal.aborted) await db.rollback().catch(()=>{});
      throw error;
    } finally {
      signal.removeEventListener('abort',cancel);
      db.destroy();
    }
  }

  private async verifyNoTriggers(db: mysql.Connection, req: SqlAppendRequest, checkChildren: boolean) {
    const unavailable = checkChildren
      ? '无法核对目标表触发器和跨库外键。需确认 TRIGGER 和全局 SELECT 权限，并关闭 partial_revokes。'
      : '无法核对目标表触发器。需确认 TRIGGER 权限，MySQL 还需能核实 partial_revokes 为关闭状态。';
    let triggers: RowDataPacket[];
    try {
      if (this.config.type === 'mysql' && !await this.canInspectTriggers(db, req, checkChildren)) throw Error(unavailable);
      [triggers] = await db.execute<RowDataPacket[]>(
        'SELECT 1 FROM information_schema.TRIGGERS WHERE EVENT_OBJECT_SCHEMA=? AND EVENT_OBJECT_TABLE=? LIMIT 1',
        [req.database, req.table]);
    } catch {
      // A native permission error can contain account names or host details.
      throw Error(unavailable);
    }
    if (triggers.length) throw Error('不支持带触发器的目标表。');
  }

  private async canInspectTriggers(db: mysql.Connection, req: SqlAppendRequest, checkChildren: boolean) {
    // An empty TRIGGERS result is not proof if the account cannot see this table's triggers.
    // Deletes and batch updates need a full view of child tables outside this database.
    const visibility = checkChildren ? ', EXISTS (SELECT 1 FROM information_schema.USER_PRIVILEGES g ' +
      "JOIN principals u ON BINARY g.GRANTEE=BINARY u.grantee WHERE g.PRIVILEGE_TYPE='SELECT') AS global_select" : '';
    const [rights] = await db.execute<RowDataPacket[]>(
      "WITH principals(grantee) AS (SELECT CONCAT(QUOTE(LEFT(CURRENT_USER(),CHAR_LENGTH(CURRENT_USER())-" +
      "CHAR_LENGTH(SUBSTRING_INDEX(CURRENT_USER(),'@',-1))-1)), '@', QUOTE(SUBSTRING_INDEX(CURRENT_USER(),'@',-1))) " +
      "UNION ALL SELECT CONCAT(QUOTE(ROLE_NAME),'@',QUOTE(ROLE_HOST)) FROM information_schema.ENABLED_ROLES), " +
      "rights_list AS (SELECT GRANTEE FROM information_schema.USER_PRIVILEGES WHERE PRIVILEGE_TYPE='TRIGGER' " +
      "UNION ALL SELECT GRANTEE FROM information_schema.SCHEMA_PRIVILEGES WHERE PRIVILEGE_TYPE='TRIGGER' AND TABLE_SCHEMA=? " +
      "UNION ALL SELECT GRANTEE FROM information_schema.TABLE_PRIVILEGES WHERE PRIVILEGE_TYPE='TRIGGER' AND TABLE_SCHEMA=? AND TABLE_NAME=?) " +
      'SELECT @@GLOBAL.partial_revokes AS partial' + visibility +
      ' FROM rights_list r JOIN principals p ON BINARY r.GRANTEE=BINARY p.grantee LIMIT 1',
      [req.database, req.database, req.table]);
    // A positive global grant alone does not prove visibility under partial revokes.
    return rights.length===1 && String(rights[0].partial)==='0' && (!checkChildren || String(rights[0].global_select)==='1');
  }

  private async verifyMergeTarget(db: mysql.Connection, req: SqlAppendRequest, updating:boolean) {
    const [effects] = await db.execute<RowDataPacket[]>(
      "SELECT 1 FROM information_schema.COLUMNS WHERE TABLE_SCHEMA=? AND TABLE_NAME=? " +
      "AND (GENERATION_EXPRESSION<>'' OR LOWER(EXTRA) LIKE '%on update%') " +
      (updating ? "UNION ALL SELECT 1 FROM information_schema.REFERENTIAL_CONSTRAINTS " +
        "WHERE UNIQUE_CONSTRAINT_SCHEMA=? AND REFERENCED_TABLE_NAME=? AND UPDATE_RULE IN ('CASCADE','SET NULL','SET DEFAULT') " : '') +
      "LIMIT 1",updating?[req.database, req.table, req.database, req.table]:[req.database, req.table]);
    if (effects.length) throw Error('目标表存在自动更新、生成列或级联更新，无法独立合并。');
  }

  private async interrupt(threadId:number) {
    if(!this.controlOptions || !Number.isSafeInteger(threadId) || threadId<=0) throw new Error('当前查询没有可取消的会话。');
    // Never accept a server thread ID from IPC. Keep the original lease until the
    // control request completes, so a late cancellation cannot hit a new query.
    const control=await mysql.createConnection(this.controlOptions);
    try {await control.query({sql:'KILL QUERY '+threadId,timeout:3000});}
    finally {control.destroy();}
  }

  private async startTransaction(database = this.config.database || '') {
    if (this.readOnly || !this.controlOptions) throw Error('请使用已连接的可写会话。');
    const options = this.controlOptions;
    return this.manual.open('mysql', database, async lost => {
      // A fresh connection cannot inherit a temporary table shadowing the target.
      const db = await mysql.createConnection({
        ...options, database, multipleStatements: false,
        connectTimeout: this.config.connectionTimeoutMs || 15000,
      });
      db.on('error', lost);
      db.on('end', lost);
      return {
        begin: async () => { await db.query({ sql: 'START TRANSACTION', timeout: 10000 }); },
        async execute(sql, statement, check, values) {
          if (statement.command !== 'SELECT') {
            const table = statement.table!;
            // Pin the target with a transaction-scoped metadata lock before
            // inspecting its engine. A concurrent ALTER cannot race this write.
            await db.query('SELECT 1 FROM ' + qualifyTable(table, 'mysql', database) + ' LIMIT 0');
            check();
            const [tables] = await db.execute<RowDataPacket[]>(
              'SELECT ENGINE, TABLE_TYPE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
              [database, table],
            );
            check();
            if (tables.length !== 1 || tables[0].ENGINE !== 'InnoDB' || tables[0].TABLE_TYPE !== 'BASE TABLE') {
              throw Error('手动事务只允许写入已核实的 InnoDB 基表。');
            }
          }
          const [result, fields] = values
            ? await db.execute({ sql, rowsAsArray: true }, values)
            : await db.query({ sql, rowsAsArray: true });
          if (!Array.isArray(result)) {
            const header = result as ResultSetHeader;
            if (!(header.serverStatus & 1)) throw Error('服务端事务已结束，请核对数据库。');
            return { names: [], rows: [], affectedRows: header.affectedRows };
          }
          if (!Array.isArray(fields) || fields.some(f => !f || Array.isArray(f))) throw Error('无法确认事务结果。');
          return { names: fields.map(f => f.name), rows: result as unknown[][] };
        },
        finish: async commit => { await db.query({ sql: commit ? 'COMMIT' : 'ROLLBACK', timeout: 10000 }); },
        cancel: () => this.interrupt(db.threadId),
        destroy: () => {
          db.destroy();
          (db as mysql.Connection & { connection?: { stream?: net.Socket } }).connection?.stream?.destroy();
        },
      };
    });
  }

  async executeQuery(sql: string, database?: string, signal?:AbortSignal): Promise<QueryExecutionResponse> {
    return this.runQuery(sql, database, signal);
  }

  private async runQuery(sql: string, database?: string, signal?: AbortSignal, bound?: { values: BoundValue[] }): Promise<QueryExecutionResponse> {
    const values = bound && validateBoundSql(sql, bound.values, 'mysql').values;
    const pool = this.ensurePool();
    const statements = values ? [sql] : splitSqlStatements(sql);
    const stopped='已取消查询。已提交的更改不会自动撤销。';
    if(signal?.aborted)throw new Error(stopped);
    const conn = await pool.getConnection();
    if(signal?.aborted || this.pool!==pool){conn.release();throw new Error(stopped);}
    const task=new AbortController();
    this.running.add(task);
    let interrupt:Promise<void>|undefined;
    let uncertain=false;
    let executing=false;
    let readTransaction=false;
    const abort=()=>task.abort();
    signal?.addEventListener('abort',abort,{once:true});
    task.signal.addEventListener('abort',()=>{
      if(!executing)return;
      interrupt=this.interrupt(conn.threadId).catch(()=>{
        uncertain=true;
        // A blocked control connection should not keep a pooled session in use.
        const raw=conn.connection as mysql.Connection & {stream?:net.Socket};
        raw.stream?.destroy(new Error('取消查询后连接已关闭。'));
        conn.destroy();
      });
    },{once:true});
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;

    try {
      if (database) {
        await conn.query(`USE ${quoteIdent(database, 'mysql')}`);
      }
      if(this.readOnly){
        await conn.query('START TRANSACTION READ ONLY');
        readTransaction=true;
      }
      for (const stmtSql of statements) {
        const start = performance.now();
        try {
          if(task.signal.aborted) throw new Error(stopped);
          if(this.readOnly) assertReadOnlySql(stmtSql,'mysql');
          executing=true;
          const [res, fields] = values
            ? await conn.execute({ sql: stmtSql, rowsAsArray: true }, values)
            : await conn.query({ sql: stmtSql, rowsAsArray: true });
          executing=false;
          if(task.signal.aborted)throw new Error(stopped);
          const durationMs = Math.round(performance.now() - start);
          if (Array.isArray(res)) {
            if (!Array.isArray(fields) || fields.some(f => !f || Array.isArray(f))) {
              throw Error('此调用返回多个结果集，无法安全映射列名。');
            }
            const labels = uniqueLabels(fields.map(f => f.name));
            const columns = labels.map(name => ({name}));
            const rows = (res as unknown[][]).map(values => namedRow(labels, values));
            results.push({
              sql: stmtSql,
              columns,
              rows,
              rowCount: rows.length,
              durationMs,
              message: `${rows.length} rows returned`,
            });
          } else {
            const header = res as ResultSetHeader;
            results.push({
              sql: stmtSql,
              columns: [],
              rows: [],
              rowCount: 0,
              affectedRows: header.affectedRows ?? 0,
              durationMs,
              message: `Query OK (${header.affectedRows ?? 0} rows affected)`,
            });
          }
        } catch (err) {
          executing=false;
          hasError = true;
          results.push({
            sql: stmtSql,
            columns: [],
            rows: [],
            rowCount: 0,
            durationMs: Math.round(performance.now() - start),
            cancelled: task.signal.aborted,
            error: uncertain ? '已停止等待，无法确认服务端执行状态，请核对结果。' :
              task.signal.aborted ? stopped : values ? boundError : err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
    } finally {
      this.running.delete(task);
      signal?.removeEventListener('abort',abort);
      await interrupt;
      // An editor batch owns its session. USE, temporary tables and unfinished
      // transactions must never leak to another tab or a later grid write.
      if (!readTransaction || task.signal.aborted || (database && database!==this.config.database)) {
        conn.destroy();
      } else {
        try {await conn.rollback();conn.release();} catch {conn.destroy();}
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
        error: READ_ONLY_ERROR,
      };
    }
    const pool = this.ensurePool();
    let commands;
    try { commands = compileBatch(req, 'mysql'); } catch (err) { return failedBatch(err); }
    const statements: string[] = [];
    const conn = await pool.getConnection();
    let affectedRows = 0;

    try {
      await conn.beginTransaction();
      // Hold the table metadata lock before checking the engine, including for empty tables.
      await conn.query('SELECT 1 FROM ' + qualifyTable(req.table, 'mysql', req.database) + ' LIMIT 0');
      const [engine] = await conn.execute<RowDataPacket[]>(
        'SELECT ENGINE FROM information_schema.TABLES WHERE TABLE_SCHEMA = ? AND TABLE_NAME = ?',
        [req.database, req.table]);
      if (engine[0]?.ENGINE !== 'InnoDB') throw Error('无法确认目标表支持事务回滚，已停止提交。');
      for (const [index, command] of commands.entries()) {
        const [res] = await conn.execute<ResultSetHeader>(command.sql, command.args);
        statements.push(command.sql);
        affectedRows += expectOne(res.affectedRows, index);
      }
      await conn.commit();
      return { success: true, executedStatements: statements, affectedRows };
    } catch (err) {
      await conn.rollback().catch(() => conn.destroy());
      return {
        success: false,
        executedStatements: statements,
        affectedRows: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      conn.release();
    }
  }

  previewDDL(req: DDLChangeRequest): string[] {
    return buildDDLStatements({
      dialect: 'mysql',
      database: req.database,
      table: req.table,
      isNewTable: req.isNewTable,
      columns: req.columns,
      indexes: req.indexes,
    });
  }

  async applyDDL(
    req: DDLChangeRequest
  ): Promise<{ success: boolean; statements: string[]; error?: string }> {
    if (this.readOnly) {
      return { success: false, statements: [], error: READ_ONLY_ERROR };
    }
    const pool = this.ensurePool();
    const statements = this.previewDDL(req);
    try {
      for (const s of statements) {
        await pool.query(s);
      }
      return { success: true, statements };
    } catch (err) {
      return {
        success: false,
        statements,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAllRows(database: string, table: string): Promise<Record<string, unknown>[]> {
    const pool = this.ensurePool();
    const [rows] = await pool.query<RowDataPacket[]>(
      `SELECT * FROM ${qualifyTable(table, 'mysql', database)}`
    );
    return rows as Record<string, unknown>[];
  }
}
