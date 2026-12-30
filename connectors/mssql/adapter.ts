import {
  assertReadOnlySql,
  buildDDLStatements,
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
import { compileBatch, expectOne, failedBatch, namedRow, uniqueLabels } from '../../drivers/sqlGrid';
import { boundError, validateBoundSql, type BoundValue } from '../../drivers/boundSql';
import { manualStatement } from '../../drivers/manualSql';
import sql from 'mssql';

const SYSTEM_MSSQL_DBS = new Set(['master', 'tempdb', 'model', 'msdb']);

export class MssqlAdapter implements SqlAdapter {
  readonly capabilities = {
    'sql.safe-mutations': true,
    'sql.bound-query': (text: string, values: BoundValue[], database?: string, signal?: AbortSignal) =>
      this.runQuery(text, database, { values, signal }),
  };
  private readonly running = new Set<AbortController>();
  readonly kind = 'sql' as const;
  private pool: sql.ConnectionPool | null = null;
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
  }

  private createPool(database?: string) {
    const cfg: sql.config = {
      server: this.effectiveHost || '127.0.0.1',
      port: this.effectivePort || 1433,
      user: this.config.username || 'sa',
      password: this.config.password || '',
      database: database || this.config.database || 'master',
      connectionTimeout: this.config.connectionTimeoutMs || 15000,
      requestTimeout: 30000,
      options: {
        encrypt: Boolean(this.config.ssl?.enabled),
        trustServerCertificate: !this.config.ssl?.rejectUnauthorized,
      },
    };
    return new sql.ConnectionPool(cfg);
  }

  async connect(): Promise<void> {
    this.pool = this.createPool();
    await this.pool.connect();
  }

  async disconnect(): Promise<void> {
    for (const task of this.running) task.abort();
    if (this.pool) {
      await this.pool.close().catch(() => {});
      this.pool = null;
    }
  }

  private ensurePool(): sql.ConnectionPool {
    if (!this.pool) throw new Error('SQL Server connection is not active.');
    return this.pool;
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const pool = this.ensurePool();
    const start = performance.now();
    const res = await pool.request().query('SELECT @@VERSION AS version');
    const firstLine = String(res.recordset?.[0]?.version ?? 'SQL Server').split('\n')[0].trim();
    return { version: firstLine, latencyMs: Math.round(performance.now() - start) };
  }

  async getSchemaTree(): Promise<DatabaseTree> {
    const pool = this.ensurePool();
    let dbNames: string[];
    if (this.config.database) {
      dbNames = [this.config.database];
    } else {
      const dbRes = await pool
        .request()
        .query(`SELECT name FROM sys.databases WHERE state_desc = 'ONLINE' ORDER BY name`);
      dbNames = (dbRes.recordset || [])
        .map((r) => String(r.name))
        .filter((n) => !SYSTEM_MSSQL_DBS.has(n.toLowerCase()));
    }

    const databases: DatabaseTree['databases'] = [];
    for (const dbName of dbNames) {
      try {
        const qDb = quoteIdent(dbName, 'mssql');
        const tblRes = await pool.request().query(
          `SELECT TABLE_SCHEMA, TABLE_NAME, TABLE_TYPE FROM ${qDb}.INFORMATION_SCHEMA.TABLES ORDER BY TABLE_SCHEMA, TABLE_NAME`
        );
        const schemaMap = new Map<string, SchemaNode>();
        for (const r of tblRes.recordset || []) {
          const sName = String(r.TABLE_SCHEMA);
          let sNode = schemaMap.get(sName);
          if (!sNode) {
            sNode = { name: sName, tables: [], views: [] };
            schemaMap.set(sName, sNode);
          }
          const meta: TableMeta = {
            name: String(r.TABLE_NAME),
            schema: sName,
            type: String(r.TABLE_TYPE).includes('VIEW') ? 'view' : 'table',
          };
          if (meta.type === 'view') sNode.views.push(meta);
          else sNode.tables.push(meta);
        }
        databases.push({ name: dbName, schemas: Array.from(schemaMap.values()) });
      } catch {
        databases.push({ name: dbName, schemas: [] });
      }
    }

    return { databases };
  }

  async getTableStructure(
    database: string,
    table: string,
    schema = 'dbo'
  ): Promise<TableStructure> {
    const pool = this.ensurePool();
    const qDb = quoteIdent(database, 'mssql');
    const escSchema = schema.replace(/'/g, "''");
    const escTable = table.replace(/'/g, "''");

    const colRes = await pool.request().query(`
      SELECT c.COLUMN_NAME, c.DATA_TYPE, c.CHARACTER_MAXIMUM_LENGTH, c.NUMERIC_PRECISION, c.NUMERIC_SCALE,
             c.IS_NULLABLE, c.COLUMN_DEFAULT,
             CASE WHEN kcu.COLUMN_NAME IS NOT NULL THEN 1 ELSE 0 END AS IS_PK
      FROM ${qDb}.INFORMATION_SCHEMA.COLUMNS c
      LEFT JOIN (
        SELECT k.TABLE_SCHEMA, k.TABLE_NAME, k.COLUMN_NAME
        FROM ${qDb}.INFORMATION_SCHEMA.TABLE_CONSTRAINTS tc
        JOIN ${qDb}.INFORMATION_SCHEMA.KEY_COLUMN_USAGE k
          ON tc.CONSTRAINT_NAME = k.CONSTRAINT_NAME AND tc.TABLE_SCHEMA = k.TABLE_SCHEMA
        WHERE tc.CONSTRAINT_TYPE = 'PRIMARY KEY'
      ) kcu ON kcu.TABLE_SCHEMA = c.TABLE_SCHEMA AND kcu.TABLE_NAME = c.TABLE_NAME AND kcu.COLUMN_NAME = c.COLUMN_NAME
      WHERE c.TABLE_SCHEMA = '${escSchema}' AND c.TABLE_NAME = '${escTable}'
      ORDER BY c.ORDINAL_POSITION
    `);

    const columns: ColumnMeta[] = (colRes.recordset || []).map((r) => {
      let colType = String(r.DATA_TYPE);
      if (r.CHARACTER_MAXIMUM_LENGTH && Number(r.CHARACTER_MAXIMUM_LENGTH) > 0) {
        colType = `${colType}(${r.CHARACTER_MAXIMUM_LENGTH})`;
      } else if (/decimal|numeric/i.test(colType) && r.NUMERIC_PRECISION) {
        colType = `${colType}(${r.NUMERIC_PRECISION},${r.NUMERIC_SCALE ?? 0})`;
      }
      return {
        name: String(r.COLUMN_NAME),
        type: colType,
        nullable: String(r.IS_NULLABLE) === 'YES',
        defaultValue: r.COLUMN_DEFAULT === null ? null : String(r.COLUMN_DEFAULT),
        primaryKey: Number(r.IS_PK) === 1,
      };
    });

    const fkRes = await pool.request().query(`
      SELECT fk.name AS constraint_name,
             cp.name AS col_name,
             tr.name AS ref_table,
             cr.name AS ref_col
      FROM ${qDb}.sys.foreign_keys fk
      JOIN ${qDb}.sys.foreign_key_columns fkc ON fk.object_id = fkc.constraint_object_id
      JOIN ${qDb}.sys.tables tp ON fkc.parent_object_id = tp.object_id
      JOIN ${qDb}.sys.schemas sp ON tp.schema_id = sp.schema_id
      JOIN ${qDb}.sys.columns cp ON fkc.parent_object_id = cp.object_id AND fkc.parent_column_id = cp.column_id
      JOIN ${qDb}.sys.tables tr ON fkc.referenced_object_id = tr.object_id
      JOIN ${qDb}.sys.columns cr ON fkc.referenced_object_id = cr.object_id AND fkc.referenced_column_id = cr.column_id
      WHERE sp.name = '${escSchema}' AND tp.name = '${escTable}'
    `);

    const foreignKeys: ForeignKeyMeta[] = (fkRes.recordset || []).map((r) => ({
      name: String(r.constraint_name),
      column: String(r.col_name),
      referencedTable: String(r.ref_table),
      referencedColumn: String(r.ref_col),
    }));

    const idxRes = await pool.request().query(`
      SELECT i.name AS idx_name, i.is_unique, i.is_primary_key, c.name AS col_name
      FROM ${qDb}.sys.indexes i
      JOIN ${qDb}.sys.index_columns ic ON i.object_id = ic.object_id AND i.index_id = ic.index_id
      JOIN ${qDb}.sys.columns c ON ic.object_id = c.object_id AND ic.column_id = c.column_id
      JOIN ${qDb}.sys.tables t ON i.object_id = t.object_id
      JOIN ${qDb}.sys.schemas s ON t.schema_id = s.schema_id
      WHERE s.name = '${escSchema}' AND t.name = '${escTable}' AND i.name IS NOT NULL
      ORDER BY i.name, ic.key_ordinal
    `);
    const idxMap = new Map<string, IndexMeta>();
    for (const r of idxRes.recordset || []) {
      const idxName = String(r.idx_name);
      const ex = idxMap.get(idxName);
      if (ex) ex.columns.push(String(r.col_name));
      else {
        idxMap.set(idxName, {
          name: idxName,
          columns: [String(r.col_name)],
          unique: Boolean(r.is_unique),
          primary: Boolean(r.is_primary_key),
        });
      }
    }

    const colLines = columns.map(
      (c) => `  ${quoteIdent(c.name, 'mssql')} ${c.type}${c.nullable ? ' NULL' : ' NOT NULL'}`
    );
    const ddl = `CREATE TABLE ${qualifyTable(table, 'mssql', database, schema)} (\n${colLines.join(',\n')}\n);`;

    return {
      database,
      schema,
      table,
      columns,
      indexes: Array.from(idxMap.values()),
      foreignKeys,
      ddl,
    };
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const pool = this.ensurePool();
    const start = performance.now();
    const schema = req.schema || 'dbo';
    const target = qualifyTable(req.table, 'mssql', req.database, schema);
    const structure = await this.getTableStructure(req.database, req.table, schema);
    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'mssql')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : ' ORDER BY (SELECT NULL)';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${target}${whereSql}${orderSql} OFFSET ${offset} ROWS FETCH NEXT ${req.pageSize} ROWS ONLY`;
    if (this.readOnly) assertReadOnlySql(dataSql,'mssql');

    const cntRes = await pool.request().query(`SELECT COUNT(*) AS total FROM ${target}${whereSql}`);
    const totalRows = Number(cntRes.recordset?.[0]?.total ?? 0);
    const dataRes = await pool.request().query(dataSql);

    return {
      columns: structure.columns,
      rows: (dataRes.recordset || []) as Record<string, unknown>[],
      totalRows,
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      executedSql: dataSql,
    };
  }

  async executeQuery(sqlText: string, database?: string): Promise<QueryExecutionResponse> {
    return this.runQuery(sqlText, database);
  }

  private async runQuery(sqlText: string, database?: string,
    bound?: { values: BoundValue[]; signal?: AbortSignal }): Promise<QueryExecutionResponse> {
    const values = bound && validateBoundSql(sqlText, bound.values, 'mssql').values;
    if (values) {
      // A semicolon is optional between independent T-SQL commands. Require a complete grammar.
      try { manualStatement(sqlText, 'mssql', database || '', values.length); }
      catch { throw Error('SQL Server 参数绑定仅支持单条简单的 SELECT、INSERT、UPDATE 或 DELETE。'); }
    }
    const pool = this.ensurePool();
    const statements = values ? [sqlText] : splitSqlStatements(sqlText);
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;

    for (const stmtSql of statements) {
      const start = performance.now();
      const task = new AbortController();
      const abort = () => task.abort();
      let scoped: sql.ConnectionPool | undefined;
      try {
        if (this.readOnly) assertReadOnlySql(stmtSql,'mssql');
        if (values) {
          if (bound?.signal?.aborted) task.abort();
          task.signal.throwIfAborted();
          bound?.signal?.addEventListener('abort', abort, { once: true });
          this.running.add(task);
          // Select the target through the connection config, never by prefixing a bound query.
          if (database && database !== (this.config.database || 'master')) {
            scoped = this.createPool(database);
            await scoped.connect();
            task.signal.throwIfAborted();
          }
        }
        const batchSql = !values && database ? `USE ${quoteIdent(database, 'mssql')};\n${stmtSql}` : stmtSql;
        const request = (scoped ?? pool).request();
        if (values) {
          task.signal.addEventListener('abort', () => request.cancel(), { once: true });
          values.forEach((value, i) => {
            const type = typeof value === 'boolean' ? sql.Bit :
              typeof value !== 'number' ? sql.NVarChar(sql.MAX) :
              !Number.isInteger(value) ? sql.Float :
              value < -2147483648 || value > 2147483647 ? sql.BigInt : sql.Int;
            request.input('cb' + (i + 1), type, value);
          });
        }
        request.arrayRowMode = true;
        const res = await request.query<unknown[]>(batchSql);
        task.signal.throwIfAborted();
        const durationMs = Math.round(performance.now() - start);

        if (res.recordset) {
          const metadata = res.columns?.[0];
          if (!metadata) throw Error('未收到结果集列名。');
          const labels = uniqueLabels(metadata.map(c => c.name));
          const rows = res.recordset.map(row => namedRow(labels, row));
          const cols = labels.map(name => ({name}));
          results.push({
            sql: stmtSql,
            columns: cols.length > 0 ? cols : rows[0] ? Object.keys(rows[0]).map((name) => ({ name })) : [],
            rows,
            rowCount: rows.length,
            durationMs,
            message: `${rows.length} rows returned`,
          });
        } else {
          const affected = (res.rowsAffected || []).reduce((a, b) => a + b, 0);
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
      } catch (err) {
        hasError = true;
        results.push({
          sql: stmtSql,
          columns: [],
          rows: [],
          rowCount: 0,
          durationMs: Math.round(performance.now() - start),
          cancelled: task.signal.aborted,
          error: task.signal.aborted ? '已取消查询。已提交的更改不会自动撤销。' :
            values ? boundError : err instanceof Error ? err.message : String(err),
        });
        break;
      } finally {
        bound?.signal?.removeEventListener('abort', abort);
        this.running.delete(task);
        await scoped?.close().catch(() => {});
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
    const pool = this.ensurePool();
    let commands;
    try { commands = compileBatch(req, 'mssql'); } catch (err) { return failedBatch(err); }
    const statements: string[] = [];
    const tx = new sql.Transaction(pool);
    let affectedRows = 0;

    try {
      await tx.begin();
      for (const [index, command] of commands.entries()) {
        const request = new sql.Request(tx);
        command.args.forEach((value, i) => request.input('p' + (i + 1), value));
        const res = await request.query(command.sql);
        statements.push(command.sql);
        affectedRows += expectOne(res.rowsAffected.reduce((a, b) => a + b, 0), index);
      }
      await tx.commit();
      return { success: true, executedStatements: statements, affectedRows };
    } catch (err) {
      await tx.rollback().catch(() => {});
      return {
        success: false,
        executedStatements: statements,
        affectedRows: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  previewDDL(req: DDLChangeRequest): string[] {
    return buildDDLStatements({
      dialect: 'mssql',
      database: req.database,
      schema: req.schema || 'dbo',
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
      return { success: false, statements: [], error: 'Connection is in read-only mode.' };
    }
    const pool = this.ensurePool();
    const statements = this.previewDDL(req);
    try {
      for (const s of statements) {
        await pool.request().query(s);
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

  async getAllRows(
    database: string,
    table: string,
    schema = 'dbo'
  ): Promise<Record<string, unknown>[]> {
    const pool = this.ensurePool();
    const res = await pool
      .request()
      .query(`SELECT TOP 50000 * FROM ${qualifyTable(table, 'mssql', database, schema)}`);
    return (res.recordset || []) as Record<string, unknown>[];
  }
}
