import {
  assertReadOnlySql,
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
  type SchemaNode,
  type SqlAdapter,
  type TableDataRequest,
  type TableDataResponse,
  type TableMeta,
  type TableStructure,
} from '../../sdk/driver';
import { compileBatch, expectOne, failedBatch, namedRow, uniqueLabels } from '../sqlGrid';
import { ManualSessions } from '../manualTransaction';
import { boundError, validateBoundSql, type BoundValue } from '../boundSql';
import { consumeRows, verifiedBatches, verifyFields, withCancellation, type SqlRowStream, type SqlVerifiedAppend } from '../tableStream';
import type { SqlVerifiedMerge } from '../tableStream';
import { mergeBatches, mergeRequest } from '../verifiedMerge';
import { batchDigest, batchOperation, batchRequest, writeBatch, type SqlVerifiedBatch } from '../verifiedBatch';
import { replaceRequest, replaceRows, type SqlVerifiedReplace } from '../verifiedReplace';
import { deleteRequest, deleteRows, type SqlVerifiedDelete } from '../verifiedDelete';
import { schemaRequest, type SqlSchemaSession } from '../schemaSession';
import { lockedSchemaWork, postgresBatchIdentity, runDesignerDDL, designerStatements } from './schemaSession';
import { createRequest, type CreateResult, type SqlSchemaCreate } from '../schemaCreate';
import { cycleRequest, rolledBackCycle, type CycleResult, type SqlSchemaCycle } from '../schemaCycle';
import { postgresCreate, postgresCycle } from './schemaCreate';
import { catalogRequest, type SqlCatalogSearch } from '../catalogSearch';
import { postgresCatalog, postgresRoutines } from './catalog';
import { routineRequest, type SqlRoutines } from '../routines';
import { Client, Pool, types, type PoolConfig } from 'pg';

// JSON null is not SQL NULL. The default JSON/Date parsers also round large
// decimals and fractional seconds. Preserve server text on these cursors only.
const transferTypes = {
  getTypeParser: ((oid: number, format?: 'text'|'binary') =>
    format!=='binary' && [114,3802,1082,1114,1184].includes(oid)
      ? (text:string)=>text : types.getTypeParser(oid,format)) as typeof types.getTypeParser,
};

// pg_index.indkey also lists INCLUDE columns. Only the first indnkeyatts
// positions identify rows, both for append readback and for locked updates.
const verifiedPrimaryKeySql =
  'SELECT a.attname FROM pg_catalog.pg_class c JOIN pg_catalog.pg_index i ON i.indrelid=c.oid ' +
  'CROSS JOIN LATERAL pg_catalog.unnest(i.indkey) WITH ORDINALITY k(attnum,ord) ' +
  'JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum=k.attnum ' +
  "WHERE c.oid=$1::regclass AND c.relkind='r' AND NOT c.relrowsecurity AND i.indisprimary " +
  'AND i.indisvalid AND i.indisready AND i.indimmediate AND k.ord <= i.indnkeyatts';

export class PostgresAdapter implements SqlAdapter {
  readonly capabilities: Readonly<Record<string, unknown>>;
  private readonly manual = new ManualSessions();
  private readonly running = new Set<AbortController>();
  readonly kind = 'sql' as const;
  private readonly pools = new Map<string, Pool>();
  private readonly defaultDb: string;
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.defaultDb = config.database || 'postgres';
    this.readOnly = Boolean(config.readOnly);
    this.capabilities = {
      'sql.safe-mutations': true, 'sql.cancel-query': true,
      'sql.bound-query': (sql: string, values: BoundValue[], database?: string, signal?: AbortSignal) =>
        this.runQuery(sql, database, signal, { values }),
      'sql.stream-rows': this.streamRows,
      ...(config.type === 'postgresql' && { 'sql.schema-session': this.schemaSession,
        'sql.schema-create': this.schemaCreate, 'sql.catalog-search': this.catalogSearch, 'sql.routines': this.routines }),
      ...(!this.readOnly && { 'sql.verified-append': this.appendRows }),
      ...(!this.readOnly && config.type === 'postgresql' && { 'sql.verified-merge': this.mergeRows,
        'sql.verified-replace': this.replaceTable, 'sql.verified-delete': this.deleteSelected, 'sql.verified-batch': this.batchRows, 'sql.schema-cycle': this.schemaCycle }),
      ...(!this.readOnly && { 'sql.manual-transaction': (database?: string) => this.startTransaction(database) }),
    };
  }

  private async transactionSession(database: string, parent: AbortSignal, readOnly: boolean,
    work: (db: Client, signal: AbortSignal) => Promise<void>, rolledBack?:()=>void) {
    return withCancellation(this.running,parent,async signal => {
      if (!readOnly && this.readOnly) throw Error('只读连接不能写入。');
      this.getPool(database);
      const db = new Client({...this.connectionOptions(database),statement_timeout:30000});
      let lost = false;
      db.on('error',()=>{ lost=true; });
      let closing: Promise<void> | undefined;
      const close = () => { closing ??= db.end().catch(()=>{}); };
      signal.addEventListener('abort',close,{once:true});
      try {
        await db.connect();
        signal.throwIfAborted();
        await db.query(readOnly ? 'BEGIN READ ONLY' : 'BEGIN');
        try {
          await work(db,signal);
          signal.throwIfAborted();
          if (lost) throw Error('服务端会话已断开。');
        } catch (error) {
          if (!closing && !lost) {
            const response=await db.query('ROLLBACK').catch(()=>undefined);
            if (response?.command==='ROLLBACK') rolledBack?.();
          }
          throw error;
        }
        signal.removeEventListener('abort',close);
        if (!readOnly) {
          try {
            const res = await db.query('COMMIT');
            if (res.command !== 'COMMIT') throw Error();
          } catch { throw Error('提交结果未知，请先核对目标表。'); }
        } else await db.query('ROLLBACK');
      } finally {
        signal.removeEventListener('abort',close);
        close();
        await closing;
      }
    });
  }

  private schemaSession: SqlSchemaSession = async (input, work, parent) => {
    const req = schemaRequest('postgresql', input, this.readOnly);
    await this.transactionSession(req.database, parent, !req.write,
      (db, signal) => lockedSchemaWork(db, req, work, signal));
  };

  private async createSession<T extends CreateResult|CycleResult>(
    req:{database:string;schema?:string;action:string}, parent:AbortSignal,
    work:(db:Client,signal:AbortSignal)=>Promise<T>, rolledBack?:()=>void) {
    if ((this.config.database && req.database !== this.config.database) || /^(pg_|information_schema$)/i.test(req.schema!)) {
      throw Error('请选择当前 PostgreSQL 连接中的用户 Schema。');
    }
    let result:T|undefined;
    try {
      await this.transactionSession(req.database, parent, req.action !== 'create', async (db, signal) => {
        result = await work(db,signal);
      },rolledBack);
      return result!;
    } catch (error) {
      if (error instanceof Error && error.message === '提交结果未知，请先核对目标表。') throw error;
      parent.throwIfAborted();
      throw Error('无法核实或创建 PostgreSQL 空表，请检查权限、名称冲突及表定义。');
    }
  }

  private schemaCreate: SqlSchemaCreate = async (input, parent) => {
    const req = createRequest('postgresql', input, this.readOnly);
    return this.createSession(req,parent,(db,signal)=>postgresCreate(db,req,signal));
  };

  private schemaCycle: SqlSchemaCycle = async (input, parent) => {
    const req = cycleRequest('postgresql',input,this.readOnly);
    let complete=-1,rolledBack=false;
    try {
      return await this.createSession(req,parent,
        (db,signal)=>postgresCycle(db,req,signal,count=>{complete=count;}),
        ()=>{rolledBack=true;});
    } catch (error) {
      // A lost connection or missing COMMIT acknowledgement cannot prove rollback.
      if (rolledBack && complete>=0) return rolledBackCycle(req.members.length*2,complete);
      throw error;
    }
  };

  private streamRows: SqlRowStream = (req,push,parent) => this.transactionSession(req.database,parent,true,async (db,signal) => {
    assertReadOnlySql(req.sql,'postgresql');
    await db.query('DECLARE cb_source NO SCROLL CURSOR FOR '+req.sql);
    for (;;) {
      signal.throwIfAborted();
      const batch = await db.query({ text:'FETCH FORWARD 128 FROM cb_source', rowMode:'array',types:transferTypes });
      verifyFields(batch.fields.map(f=>f.name),req.fields);
      await consumeRows(batch.rows,req.fields,push,signal);
      if (batch.rows.length < 128) return;
    }
  });

  private appendRows: SqlVerifiedAppend = (req,produce,parent) => this.transactionSession(req.database,parent,false,async (db,signal) => {
    const target = qualifyTable(req.table,'postgresql',req.database,req.schema);
    await db.query('LOCK TABLE '+target+' IN ROW EXCLUSIVE MODE');
    const hooks=await db.query(
      'SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=$1::regclass AND NOT tgisinternal '+
      'UNION ALL SELECT 1 FROM pg_catalog.pg_rewrite WHERE ev_class=$1::regclass LIMIT 1',[target]);
    if (hooks.rows.length) throw Error('不支持带触发器或重写规则的目标表。');
    const pk = await db.query(verifiedPrimaryKeySql, [target]);
    verifyFields(pk.rows.map(r=>String(r.attname)).sort(),[...req.keys].sort());
    await produce(verifiedBatches('postgresql',req,
      async (text,values) => (await db.query({text,values})).rowCount ?? -1,
      async (text,values) => (await db.query({text,values,rowMode:'array',types:transferTypes})).rows,signal));
  });

  private deleteSelected: SqlVerifiedDelete = async (input, beforeCommit, parent) => {
    const req = deleteRequest(input, 'postgresql');
    if (this.readOnly || this.config.type !== 'postgresql' || (this.config.database && this.config.database !== req.database)) {
      throw Error('请选择当前可写连接对应的数据库。');
    }
    const { database, table, schema = 'public' } = req;
    const scope = schemaRequest('postgresql', { database, table, schema, write: true }, this.readOnly);
    let result:string|undefined;
    await this.transactionSession(database, parent, req.preview, (db, signal) =>
      lockedSchemaWork(db, { ...scope, write: !req.preview }, async session => {
        const { structure, revision } = await session.inspect();
        verifyFields(structure.columns.map(c => c.name).sort(), [...req.fields].sort());
        const target = qualifyTable(table, 'postgresql', database, schema);
        const pk = await db.query(verifiedPrimaryKeySql, [target]);
        verifyFields(pk.rows.map(row => String(row.attname)).sort(), [...req.keys].sort());
        result=await deleteRows('postgresql', req, revision, beforeCommit, signal, {
          async select(text, values) {
            return (await db.query({ text, values, rowMode: 'array', types: transferTypes })).rows;
          },
          async write(text, values) {
            if (req.preview) throw Error('预览不能写入。');
            return (await db.query({ text, values })).rowCount ?? -1;
          },
        });
      }, signal, 'delete'));
    if (!result) throw Error('未收到删除核对回执。');
    return result;
  };

  private replaceTable: SqlVerifiedReplace = async (input, review, verified, parent) => {
    const req = replaceRequest(input, 'postgresql');
    if (this.readOnly || this.config.type !== 'postgresql' || (this.config.database && this.config.database !== req.database)) {
      throw Error('请选择当前可写连接对应的数据库。');
    }
    const { database, table, schema = 'public' } = req;
    const scope = schemaRequest('postgresql', { database, table, schema, write: true }, this.readOnly);
    await this.transactionSession(database, parent, req.preview, (db, signal) =>
      lockedSchemaWork(db, { ...scope, write: !req.preview }, async session => {
        const { structure, revision } = await session.inspect();
        verifyFields(structure.columns.map(c => c.name).sort(), [...req.fields].sort());
        const target = qualifyTable(table, 'postgresql', database, schema);
        const pk = await db.query(verifiedPrimaryKeySql, [target]);
        verifyFields(pk.rows.map(row => String(row.attname)).sort(), [...req.keys].sort());
        await replaceRows('postgresql', req, revision, review, verified, signal, {
          async select(text, values) {
            return (await db.query({ text, values, rowMode: 'array', types: transferTypes })).rows;
          },
          async write(text, values) {
            if (req.preview) throw Error('预览不能写入。');
            return (await db.query({ text, values })).rowCount ?? -1;
          },
        });
      }, signal, 'replace'));
  };

  private async verifyMergeTable(db:Client, target:string, keys:string[],updating:boolean) {
    const unsafe = await db.query(
      "SELECT 1 FROM pg_catalog.pg_trigger WHERE tgrelid=$1::regclass AND (NOT tgisinternal OR tgenabled NOT IN ('O','A')) " +
      'UNION ALL SELECT 1 FROM pg_catalog.pg_rewrite WHERE ev_class=$1::regclass ' +
      'UNION ALL SELECT 1 FROM pg_catalog.pg_inherits WHERE inhparent=$1::regclass OR inhrelid=$1::regclass ' +
      (updating ? "UNION ALL SELECT 1 FROM pg_catalog.pg_constraint WHERE confrelid=$1::regclass AND confupdtype IN ('c','n','d') " : '') +
      "UNION ALL SELECT 1 FROM pg_catalog.pg_attribute WHERE attrelid=$1::regclass AND attgenerated<>'' LIMIT 1", [target]);
    if (unsafe.rows.length) throw Error('不支持带触发器、重写规则、继承、级联更新或生成列的目标表。');
    const pk = await db.query(verifiedPrimaryKeySql, [target]);
    verifyFields(pk.rows.map(row => String(row.attname)).sort(), [...keys].sort());
  }

  private batchRows: SqlVerifiedBatch = async (input, action, parent) => {
    if (this.readOnly || this.config.type!=='postgresql') throw Error('当前连接不能提交整批传输。');
    const tables = batchRequest(input,'postgresql');
    const operation=batchOperation(action,tables.length);
    const inspect=operation.action==='inspect';
    const {database,schema='public'} = tables[0];
    if (/^(pg_|information_schema$)/i.test(schema)) throw Error('不能写入系统目录。');
    let digest:string|undefined;
    await this.transactionSession(database,parent,inspect,async(db,signal)=>{
      if (inspect) await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
      await db.query('SET LOCAL search_path = pg_catalog');
      await db.query("SET LOCAL lock_timeout = '10s'");
      const ordered = tables.map(t=>({target:qualifyTable(t.table,'postgresql',database,schema),keys:t.keys,table:t.table,mode:t.mode}))
        .sort((a,b)=>a.target<b.target?-1:a.target>b.target?1:0);
      for (const {target} of ordered) {
        signal.throwIfAborted();
        await db.query('LOCK TABLE ONLY '+target+(inspect?' IN ACCESS SHARE MODE':' IN SHARE ROW EXCLUSIVE MODE'));
      }
      const role = await db.query("SELECT current_setting('session_replication_role') AS role");
      if (role.rows[0]?.role!=='origin') throw Error('无法确认 PostgreSQL 外键检查已启用。');
      const revisions:string[]=[];
      for (const {target,keys,table,mode} of ordered) {
        await this.verifyMergeTable(db,target,keys,mode==='update'||mode==='upsert');
        revisions.push(await postgresBatchIdentity(db,{database,schema,table,write:!inspect}));
      }
      digest=batchDigest(tables,revisions,operation);
      if (operation.action==='inspect') return;
      await db.query('SET CONSTRAINTS ALL IMMEDIATE');
      await writeBatch('postgresql',tables,operation,signal,()=>({
        async select(text,values) {
          return (await db.query({text,values,rowMode:'array',types:transferTypes})).rows;
        },
        async write(text,values) { return (await db.query({text,values})).rowCount ?? -1; },
      }));
      signal.throwIfAborted();
      operation.verified();
    });
    if (!digest) throw Error('未获取目标表结构版本。');
    return digest;
  };

  private mergeRows: SqlVerifiedMerge = async (input, produce, observe, parent) => {
    if (this.readOnly || this.config.type !== 'postgresql') throw Error('当前连接不能合并。');
    const req = mergeRequest(input, 'postgresql');
    await this.transactionSession(req.database, parent, req.preview, async (db, signal) => {
      const target = qualifyTable(req.table, 'postgresql', req.database, req.schema);
      if (req.preview) await db.query('SELECT 1 FROM ' + target + ' LIMIT 0');
      else await db.query('LOCK TABLE ' + target + ' IN ROW EXCLUSIVE MODE');
      await this.verifyMergeTable(db,target,req.keys,req.mode==='update'||req.mode==='upsert');
      await mergeBatches('postgresql', req, produce, observe, signal, {
        async select(text, values) {
          return (await db.query({ text, values, rowMode:'array', types:transferTypes })).rows;
        },
        async write(text, values) {
          if (req.preview) throw Error('预览不能写入。');
          return (await db.query({ text, values })).rowCount ?? -1;
        },
      });
    });
  };

  private connectionOptions(database: string, control = false): PoolConfig {
    const sslOpts = buildTlsOptions(this.config.ssl);
    const poolCfg: PoolConfig = {
      host: this.effectiveHost,
      port: this.effectivePort || 5432,
      user: this.config.username || 'postgres',
      password: this.config.password || '',
      database,
      max: 5,
      connectionTimeoutMillis: control ? 3000 : this.config.connectionTimeoutMs || 15000,
      ...(control ? {query_timeout: 3000, statement_timeout: 3000} : {}),
      ...(sslOpts ? { ssl: sslOpts } : {}),
    };
    return poolCfg;
  }

  private createPoolForDb(database: string, control = false): Pool {
    return new Pool(this.connectionOptions(database, control));
  }

  private getPool(database?: string): Pool {
    const dbName = database || this.defaultDb;
    let pool = this.pools.get(dbName);
    if (!pool) {
      pool = this.createPoolForDb(dbName);
      this.pools.set(dbName, pool);
    }
    return pool;
  }

  async connect(): Promise<void> {
    const pool = this.getPool(this.defaultDb);
    const client = await pool.connect();
    client.release();
    this.manual.enable();
  }

  async disconnect(): Promise<void> {
    await this.manual.disconnect();
    for (const task of this.running) task.abort();
    const closing = Array.from(this.pools.values()).map((p) => p.end().catch(() => {}));
    await Promise.all(closing);
    this.pools.clear();
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const pool = this.getPool();
    const start = performance.now();
    const res = await pool.query('SHOW server_version');
    const ver = String(res.rows[0]?.server_version ?? 'PostgreSQL');
    return { version: `PostgreSQL ${ver}`, latencyMs: Math.round(performance.now() - start) };
  }

  private routines: SqlRoutines = (input, parent) => withCancellation(this.running, parent, async signal => {
    if (this.config.type !== 'postgresql' || !this.pools.has(this.defaultDb)) throw Error('请先连接 PostgreSQL。');
    const req = routineRequest(input, true, this.config.database);
    return postgresRoutines(req, signal, this.connectionOptions(req.database, true));
  });

  private catalogSearch: SqlCatalogSearch = (input, parent) => withCancellation(this.running, parent, async signal => {
    if (this.config.type !== 'postgresql' || !this.pools.has(this.defaultDb)) throw Error('请先连接 PostgreSQL。');
    const req = catalogRequest('postgresql', input, this.config.database);
    const database = req.action === 'databases' ? this.defaultDb : req.database;
    return postgresCatalog(req, signal, this.connectionOptions(database, true), this.config.database);
  });

  async getSchemaTree(): Promise<DatabaseTree> {
    const mainPool = this.getPool();
    let dbNames: string[];
    if (this.config.database) {
      dbNames = [this.config.database];
    } else {
      const dbRes = await mainPool.query(
        `SELECT datname FROM pg_database WHERE datistemplate = false ORDER BY datname ASC`
      );
      dbNames = dbRes.rows.map((r) => String(r.datname));
    }

    const databases: DatabaseTree['databases'] = [];
    for (const dbName of dbNames) {
      try {
        const pool = this.getPool(dbName);
        const schemaRes = await pool.query(
          `SELECT schema_name FROM information_schema.schemata
           WHERE schema_name NOT IN ('pg_catalog', 'information_schema')
             AND schema_name NOT LIKE 'pg_toast%'
             AND schema_name NOT LIKE 'pg_temp%'
           ORDER BY schema_name ASC`
        );
        const tableRes = await pool.query(
          `SELECT table_schema, table_name, table_type
           FROM information_schema.tables
           WHERE table_schema NOT IN ('pg_catalog', 'information_schema')
           ORDER BY table_schema, table_name ASC`
        );

        const schemaMap = new Map<string, SchemaNode>();
        for (const s of schemaRes.rows) {
          const sName = String(s.schema_name);
          schemaMap.set(sName, { name: sName, tables: [], views: [] });
        }

        for (const t of tableRes.rows) {
          const sName = String(t.table_schema);
          let sNode = schemaMap.get(sName);
          if (!sNode) {
            sNode = { name: sName, tables: [], views: [] };
            schemaMap.set(sName, sNode);
          }
          const meta: TableMeta = {
            name: String(t.table_name),
            schema: sName,
            type: String(t.table_type).includes('VIEW') ? 'view' : 'table',
          };
          if (meta.type === 'view') sNode.views.push(meta);
          else sNode.tables.push(meta);
        }

        databases.push({
          name: dbName,
          schemas: Array.from(schemaMap.values()),
        });
      } catch {
        databases.push({ name: dbName, schemas: [] });
      }
    }

    return { databases };
  }

  async getTableStructure(
    database: string,
    table: string,
    schema = 'public'
  ): Promise<TableStructure> {
    const pool = this.getPool(database);

    const colRes = await pool.query(
      `SELECT c.column_name,
              c.udt_name,
              c.data_type,
              c.character_maximum_length,
              c.numeric_precision,
              c.numeric_scale,
              c.is_nullable,
              c.column_default,
              EXISTS (
                SELECT 1
                FROM information_schema.table_constraints tc
                JOIN information_schema.key_column_usage kcu
                  ON tc.constraint_name = kcu.constraint_name
                 AND tc.table_schema = kcu.table_schema
                 AND tc.table_name = kcu.table_name
                WHERE tc.constraint_type = 'PRIMARY KEY'
                  AND tc.table_schema = c.table_schema
                  AND tc.table_name = c.table_name
                  AND kcu.column_name = c.column_name
              ) AS is_pk
       FROM information_schema.columns c
       WHERE c.table_schema = $1 AND c.table_name = $2
       ORDER BY c.ordinal_position ASC`,
      [schema, table]
    );

    const columns: ColumnMeta[] = colRes.rows.map((r) => {
      let colType = String(r.data_type);
      if (r.character_maximum_length) {
        colType = `${colType}(${r.character_maximum_length})`;
      } else if (colType === 'numeric' && r.numeric_precision) {
        colType = `numeric(${r.numeric_precision},${r.numeric_scale ?? 0})`;
      }
      const def = r.column_default === null ? null : String(r.column_default);
      return {
        name: String(r.column_name),
        type: colType,
        nullable: String(r.is_nullable) === 'YES',
        defaultValue: def,
        primaryKey: Boolean(r.is_pk),
        autoIncrement: Boolean(def && def.includes('nextval(')),
      };
    });

    const idxRes = await pool.query(
      `SELECT indexname, indexdef FROM pg_indexes WHERE schemaname = $1 AND tablename = $2`,
      [schema, table]
    );
    const indexes: IndexMeta[] = idxRes.rows.map((r) => {
      const def = String(r.indexdef || '');
      const colMatch = def.match(/\(([^)]+)\)/);
      const cols = colMatch ? colMatch[1].split(',').map((s) => s.trim().replace(/"/g, '')) : [];
      return {
        name: String(r.indexname),
        columns: cols,
        unique: /CREATE UNIQUE INDEX/i.test(def),
        primary: String(r.indexname).endsWith('_pkey'),
      };
    });

    const fkRes = await pool.query(
      `SELECT fk.conname AS constraint_name, src_col.attname AS column_name, dst.relname AS ref_table,
              dst_ns.nspname AS ref_schema, dst_col.attname AS ref_col
       FROM pg_constraint fk
       JOIN pg_class src ON src.oid = fk.conrelid
       JOIN pg_namespace src_ns ON src_ns.oid = src.relnamespace
       JOIN pg_class dst ON dst.oid = fk.confrelid
       JOIN pg_namespace dst_ns ON dst_ns.oid = dst.relnamespace
       CROSS JOIN LATERAL generate_subscripts(fk.conkey, 1) AS pos(n)
       JOIN pg_attribute src_col ON src_col.attrelid = src.oid AND src_col.attnum = fk.conkey[pos.n]
       JOIN pg_attribute dst_col ON dst_col.attrelid = dst.oid AND dst_col.attnum = fk.confkey[pos.n]
       WHERE fk.contype = 'f' AND src_ns.nspname = $1 AND src.relname = $2
       ORDER BY fk.conname, pos.n`,
      [schema, table]
    );

    const foreignKeys: ForeignKeyMeta[] = fkRes.rows.map((r) => ({
      name: String(r.constraint_name),
      column: String(r.column_name),
      referencedSchema: String(r.ref_schema),
      referencedTable: String(r.ref_table),
      referencedColumn: String(r.ref_col),
    }));

    const colLines = columns.map((c) => {
      const parts = [`  ${quoteIdent(c.name, 'postgresql')} ${c.type}`];
      if (!c.nullable) parts.push('NOT NULL');
      if (c.defaultValue) parts.push(`DEFAULT ${c.defaultValue}`);
      return parts.join(' ');
    });
    const pkCols = columns.filter((c) => c.primaryKey);
    if (pkCols.length > 0) {
      colLines.push(
        `  PRIMARY KEY (${pkCols.map((c) => quoteIdent(c.name, 'postgresql')).join(', ')})`
      );
    }
    const ddl = `CREATE TABLE ${qualifyTable(table, 'postgresql', database, schema)} (\n${colLines.join(',\n')}\n);`;

    return {
      database,
      schema,
      table,
      columns,
      indexes,
      foreignKeys,
      ddl,
    };
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const pool = this.getPool(req.database);
    const start = performance.now();
    const schema = req.schema || 'public';
    const target = qualifyTable(req.table, 'postgresql', req.database, schema);
    const structure = await this.getTableStructure(req.database, req.table, schema);

    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'postgresql')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : '';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${target}${whereSql}${orderSql} LIMIT ${req.pageSize} OFFSET ${offset}`;
    if (this.readOnly) assertReadOnlySql(dataSql,'postgresql');

    const countRes = await pool.query(`SELECT COUNT(*)::bigint AS total FROM ${target}${whereSql}`);
    const totalRows = Number(countRes.rows[0]?.total ?? 0);
    const dataRes = await pool.query(dataSql);

    return {
      columns: structure.columns,
      rows: dataRes.rows as Record<string, unknown>[],
      totalRows,
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      executedSql: dataSql,
    };
  }

  private async cancelBackend(pid: number, database: string) {
    if (!Number.isInteger(pid) || pid < 1) throw Error('无法获取当前查询会话。');
    const control = this.createPoolForDb(database, true);
    try {
      const result = await control.query('SELECT pg_cancel_backend($1) AS stopped', [pid]);
      if (!result.rows[0]?.stopped) throw Error('服务端未确认取消。');
    } finally { await control.end(); }
  }

  private async startTransaction(database = this.defaultDb) {
    if (this.readOnly) throw Error('请使用可写连接。');
    return this.manual.open('postgresql', database, async lost => {
      const client = new Client(this.connectionOptions(database));
      // Install handlers before connecting. An idle backend can disappear between calls.
      client.on('error', lost);
      client.on('end', lost);
      const destroy = () => { void client.end().catch(() => {}); };
      try { await client.connect(); } catch (error) { destroy(); throw error; }
      return {
        begin: async () => {
          const result = await client.query('BEGIN');
          if (result.command !== 'BEGIN') throw Error('服务端未确认开启事务。');
        },
        async execute(sql, statement, _check, values) {
          const result = await client.query({ text: sql, rowMode: 'array', values });
          if (result.command !== statement.command) throw Error('服务端语句类型与预期不符。');
          return {
            names: result.fields.map(f => f.name), rows: result.rows,
            affectedRows: statement.command === 'SELECT' ? undefined : result.rowCount ?? 0,
          };
        },
        finish: async commit => {
          const expected = commit ? 'COMMIT' : 'ROLLBACK';
          const result = await client.query(expected);
          if (result.command !== expected) throw Error('服务端返回了不同的事务结束状态。');
        },
        cancel: () => this.cancelBackend((client as Client & {processID: number}).processID, database),
        destroy,
      };
    });
  }

  async executeQuery(sql: string, database?: string, signal?: AbortSignal): Promise<QueryExecutionResponse> {
    return this.runQuery(sql, database, signal);
  }

  private async runQuery(sql: string, database?: string, signal?: AbortSignal, bound?: { values: BoundValue[] }): Promise<QueryExecutionResponse> {
    const values = bound && validateBoundSql(sql, bound.values, 'postgresql').values;
    const pool = this.getPool(database);
    const statements = values ? [sql] : splitSqlStatements(sql);
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;

    const stopped = '已取消查询。已提交的更改不会自动撤销。';
    if (signal?.aborted) throw Error(stopped);
    const client = await pool.connect();
    const task = new AbortController();
    const abort = () => task.abort();
    let interrupt: Promise<void> | undefined;
    let released = false;
    const close = () => { if (!released) { released = true; client.release(true); } };
    // Only the leased backend may be interrupted. Keep it out of the pool until cancellation completes.
    task.signal.addEventListener('abort', () => {
      const pid = (client as typeof client & {processID: number}).processID;
      interrupt = this.cancelBackend(pid, database || this.defaultDb).catch(close);
    }, {once:true});
    signal?.addEventListener('abort', abort, {once:true});
    this.running.add(task);
    try {
      if (signal?.aborted || this.pools.get(database || this.defaultDb) !== pool) throw Error(stopped);
      for (const stmtSql of statements) {
        const start = performance.now();
        try {
          if (task.signal.aborted) throw Error(stopped);
          if (this.readOnly) assertReadOnlySql(stmtSql,'postgresql');
          if (values && this.readOnly) {
            await client.query('BEGIN READ ONLY');
            if (task.signal.aborted) throw Error(stopped);
          }
          const res = await client.query({text: stmtSql, rowMode:'array', values});
          if (task.signal.aborted) throw Error(stopped);
          const durationMs = Math.round(performance.now() - start);
          const labels = uniqueLabels(res.fields.map(f => f.name));
          const columns = labels.map(name => ({ name }));
          if (columns.length > 0) {
            results.push({
              sql: stmtSql,
              columns,
              rows: res.rows.map(row => namedRow(labels, row)),
              rowCount: res.rows.length,
              durationMs,
              message: `${res.rows.length} rows returned`,
            });
          } else {
            results.push({
              sql: stmtSql,
              columns: [],
              rows: [],
              rowCount: 0,
              affectedRows: res.rowCount ?? 0,
              durationMs,
              message: `${res.command || 'Query'} OK (${res.rowCount ?? 0} rows affected)`,
            });
          }
        } catch (err) {
          hasError = true;
          results.push({
            sql: stmtSql,
            columns: [],
            rows: [],
            rowCount: 0,
            durationMs: Math.round(performance.now() - start),
            cancelled: task.signal.aborted,
            error: task.signal.aborted ? (released ? '已停止等待，请核对服务端执行状态。' : stopped) :
              values ? boundError : err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
    } finally {
      // Never leak transactions, temp tables or SET state to another tab.
      signal?.removeEventListener('abort', abort);
      this.running.delete(task);
      await interrupt;
      close();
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
    const pool = this.getPool(req.database);
    let commands;
    try { commands = compileBatch(req, 'postgresql'); } catch (err) { return failedBatch(err); }
    const client = await pool.connect();
    const statements: string[] = [];
    let affectedRows = 0;

    try {
      await client.query('BEGIN');
      for (const [index, command] of commands.entries()) {
        const res = await client.query(command.sql, command.args);
        statements.push(command.sql);
        affectedRows += expectOne(res.rowCount, index);
      }
      await client.query('COMMIT');
      return { success: true, executedStatements: statements, affectedRows };
    } catch (err) {
      await client.query('ROLLBACK').catch(() => {});
      return {
        success: false,
        executedStatements: statements,
        affectedRows: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    } finally {
      client.release(true);
    }
  }

  previewDDL(req: DDLChangeRequest): string[] {
    return designerStatements(req);
  }

  async applyDDL(
    req: DDLChangeRequest
  ): Promise<{ success: boolean; statements: string[]; error?: string }> {
    if (this.readOnly) {
      return { success: false, statements: [], error: 'Connection is in read-only mode.' };
    }
    let statements: string[] = [];
    try {
      const draft = structuredClone(req);
      statements = this.previewDDL(draft);
      await this.transactionSession(draft.database, new AbortController().signal, false,
        (db, signal) => runDesignerDDL(db, draft, statements, signal));
      return { success: true, statements };
    } catch (err) {
      return {
        success: false,
        statements,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAllRows(
    database: string,
    table: string,
    schema = 'public'
  ): Promise<Record<string, unknown>[]> {
    const pool = this.getPool(database);
    const res = await pool.query(
      `SELECT * FROM ${qualifyTable(table, 'postgresql', database, schema)}`
    );
    return res.rows as Record<string, unknown>[];
  }
}
