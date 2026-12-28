import {
  assertReadOnlySql,
  buildDDLStatements,
  buildMutationSql,
  buildTlsOptions,
  escapeSqlLiteral,
  qualifyTable,
  quoteIdent,
  splitSqlStatements,
  type ApplyMutationsRequest,
  type ApplyMutationsResult,
  type ColumnMeta,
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
import http from 'node:http';
import https from 'node:https';
const SYSTEM_CH_DBS = new Set(['system', 'information_schema', 'INFORMATION_SCHEMA']);

interface ClickHouseJsonResponse {
  meta?: Array<{ name: string; type: string }>;
  data?: Record<string, unknown>[];
  rows?: number;
}

export class ClickhouseAdapter implements SqlAdapter {
  readonly kind = 'sql' as const;
  private readonly readOnly: boolean;
  private readonly useTls: boolean;
  private readonly agent?: https.Agent;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
    this.useTls = Boolean(config.ssl?.enabled);
    if (this.useTls) {
      const tlsOpts = buildTlsOptions(config.ssl);
      this.agent = new https.Agent(tlsOpts as https.AgentOptions);
    }
  }

  private rawRequest(sql: string, database?: string, jsonFormat = false): Promise<string> {
    const query = jsonFormat && !/\bFORMAT\s+\w+\s*;?\s*$/i.test(sql) ? `${sql}\nFORMAT JSON` : sql;
    const params = new URLSearchParams();
    if (database || this.config.database) {
      params.set('database', database || this.config.database || 'default');
    }

    const headers: Record<string, string> = {
      'Content-Type': 'text/plain; charset=utf-8',
      'Content-Length': String(Buffer.byteLength(query, 'utf8')),
    };
    if (this.config.username) {
      headers['X-ClickHouse-User'] = this.config.username;
      headers['X-ClickHouse-Key'] = this.config.password || '';
    }

    const reqOpts: https.RequestOptions = {
      hostname: this.effectiveHost || '127.0.0.1',
      port: this.effectivePort || 8123,
      path: `/?${params.toString()}`,
      method: 'POST',
      headers,
      timeout: this.config.connectionTimeoutMs || 15000,
      ...(this.agent ? { agent: this.agent } : {}),
    };

    return new Promise((resolve, reject) => {
      const transport = this.useTls ? https : http;
      const req = transport.request(reqOpts, (res) => {
        const chunks: Buffer[] = [];
        res.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
        res.on('end', () => {
          const text = Buffer.concat(chunks).toString('utf8');
          if ((res.statusCode ?? 500) >= 400) {
            reject(new Error(text.trim() || `ClickHouse HTTP ${res.statusCode}`));
          } else {
            resolve(text);
          }
        });
      });
      req.on('timeout', () => {
        req.destroy(new Error('ClickHouse request timed out.'));
      });
      req.on('error', reject);
      req.write(query);
      req.end();
    });
  }

  private async queryJson(sql: string, database?: string): Promise<ClickHouseJsonResponse> {
    const text = await this.rawRequest(sql, database, true);
    if (!text.trim()) return { meta: [], data: [], rows: 0 };
    return JSON.parse(text) as ClickHouseJsonResponse;
  }

  async connect(): Promise<void> {
    await this.ping();
  }

  async disconnect(): Promise<void> {
    this.agent?.destroy();
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const start = performance.now();
    const res = await this.queryJson('SELECT version() AS version');
    const ver = String(res.data?.[0]?.version ?? '');
    return {
      version: ver ? `ClickHouse ${ver}` : 'ClickHouse',
      latencyMs: Math.round(performance.now() - start),
    };
  }

  async getSchemaTree(): Promise<DatabaseTree> {
    let dbNames: string[];
    if (this.config.database) {
      dbNames = [this.config.database];
    } else {
      const dbRes = await this.queryJson('SELECT name FROM system.databases ORDER BY name');
      dbNames = (dbRes.data || [])
        .map((r) => String(r.name))
        .filter((d) => !SYSTEM_CH_DBS.has(d));
    }

    const databases: DatabaseTree['databases'] = [];
    for (const dbName of dbNames) {
      const esc = dbName.replace(/'/g, "''");
      const tblRes = await this.queryJson(
        `SELECT name, engine, total_rows FROM system.tables WHERE database = '${esc}' ORDER BY name`
      );
      const tables: TableMeta[] = [];
      const views: TableMeta[] = [];
      for (const row of tblRes.data || []) {
        const eng = String(row.engine || '');
        const isView = /View/i.test(eng);
        const meta: TableMeta = {
          name: String(row.name),
          type: isView ? 'view' : 'table',
          rowCount:
            row.total_rows !== null && row.total_rows !== undefined
              ? Number(row.total_rows)
              : undefined,
        };
        if (isView) views.push(meta);
        else tables.push(meta);
      }
      databases.push({ name: dbName, tables, views });
    }

    return { databases };
  }

  async getTableStructure(database: string, table: string): Promise<TableStructure> {
    const escDb = database.replace(/'/g, "''");
    const escTbl = table.replace(/'/g, "''");
    const colRes = await this.queryJson(
      `SELECT name, type, default_expression, is_in_primary_key, comment
       FROM system.columns
       WHERE database = '${escDb}' AND table = '${escTbl}'
       ORDER BY position`
    );

    const columns: ColumnMeta[] = (colRes.data || []).map((r) => ({
      name: String(r.name),
      type: String(r.type),
      nullable: /^Nullable\(/i.test(String(r.type)),
      defaultValue: r.default_expression ? String(r.default_expression) : null,
      primaryKey: Number(r.is_in_primary_key) === 1,
      comment: r.comment ? String(r.comment) : undefined,
    }));

    let ddl = '';
    try {
      const ddlRes = await this.queryJson(
        `SHOW CREATE TABLE ${qualifyTable(table, 'clickhouse', database)}`
      );
      ddl = String(ddlRes.data?.[0]?.statement ?? '');
    } catch {
      ddl = `-- Could not retrieve DDL for ${database}.${table}`;
    }

    return {
      database,
      table,
      columns,
      indexes: [],
      foreignKeys: [],
      ddl,
    };
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const start = performance.now();
    const target = qualifyTable(req.table, 'clickhouse', req.database);
    const structure = await this.getTableStructure(req.database, req.table);
    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'clickhouse')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : '';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${target}${whereSql}${orderSql} LIMIT ${req.pageSize} OFFSET ${offset}`;
    if (this.readOnly) assertReadOnlySql(dataSql,'clickhouse');

    const [cntRes, dataRes] = await Promise.all([
      this.queryJson(`SELECT count() AS total FROM ${target}${whereSql}`, req.database),
      this.queryJson(dataSql, req.database),
    ]);

    return {
      columns: structure.columns,
      rows: dataRes.data || [],
      totalRows: Number(cntRes.data?.[0]?.total ?? 0),
      page: req.page,
      pageSize: req.pageSize,
      durationMs: Math.round(performance.now() - start),
      executedSql: dataSql,
    };
  }

  async executeQuery(sql: string, database?: string): Promise<QueryExecutionResponse> {
    const statements = splitSqlStatements(sql);
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;

    for (const stmtSql of statements) {
      const start = performance.now();
      try {
        if (this.readOnly) assertReadOnlySql(stmtSql,'clickhouse');

        const expectsResult = /^\s*(SELECT|SHOW|DESCRIBE|DESC|EXPLAIN|WITH|EXISTS)/i.test(stmtSql);
        if (expectsResult) {
          const res = await this.queryJson(stmtSql, database);
          const rows = res.data || [];
          const columns = (res.meta || []).map((m) => ({ name: m.name, type: m.type }));
          results.push({
            sql: stmtSql,
            columns,
            rows,
            rowCount: rows.length,
            durationMs: Math.round(performance.now() - start),
            message: `${rows.length} rows returned`,
          });
        } else {
          await this.rawRequest(stmtSql, database, false);
          results.push({
            sql: stmtSql,
            columns: [],
            rows: [],
            rowCount: 0,
            affectedRows: 0,
            durationMs: Math.round(performance.now() - start),
            message: 'Query OK',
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
          error: err instanceof Error ? err.message : String(err),
        });
        break;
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

    const target = qualifyTable(req.table, 'clickhouse', req.database);
    const statements = req.mutations.map((m) => {
      if (m.type === 'insert') {
        return buildMutationSql(m, req.table, 'clickhouse', req.database);
      }
      if (m.type === 'update') {
        const sets = Object.entries(m.changes)
          .map(([c, v]) => `${quoteIdent(c, 'clickhouse')} = ${escapeSqlLiteral(v, 'clickhouse')}`)
          .join(', ');
        const where = Object.entries(m.primaryKeys)
          .map(([c, v]) => `${quoteIdent(c, 'clickhouse')} = ${escapeSqlLiteral(v, 'clickhouse')}`)
          .join(' AND ');
        return `ALTER TABLE ${target} UPDATE ${sets} WHERE ${where}`;
      }
      const where = Object.entries(m.primaryKeys)
        .map(([c, v]) => `${quoteIdent(c, 'clickhouse')} = ${escapeSqlLiteral(v, 'clickhouse')}`)
        .join(' AND ');
      return `ALTER TABLE ${target} DELETE WHERE ${where}`;
    });

    try {
      for (const s of statements) {
        await this.rawRequest(s, req.database, false);
      }
      return { success: true, executedStatements: statements, affectedRows: statements.length };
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
    const base = buildDDLStatements({
      dialect: 'clickhouse',
      database: req.database,
      table: req.table,
      isNewTable: req.isNewTable,
      columns: req.columns,
      indexes: [],
    });
    if (req.isNewTable && base.length > 0) {
      const pk = req.columns.find((c) => c.primaryKey)?.name || req.columns[0]?.name || 'tuple()';
      base[0] = `${base[0]}\nENGINE = MergeTree()\nORDER BY ${pk === 'tuple()' ? pk : quoteIdent(pk, 'clickhouse')}`;
    }
    return base;
  }

  async applyDDL(
    req: DDLChangeRequest
  ): Promise<{ success: boolean; statements: string[]; error?: string }> {
    if (this.readOnly) {
      return { success: false, statements: [], error: 'Connection is in read-only mode.' };
    }
    const statements = this.previewDDL(req);
    try {
      for (const s of statements) {
        await this.rawRequest(s, req.database, false);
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
    const res = await this.queryJson(
      `SELECT * FROM ${qualifyTable(table, 'clickhouse', database)} LIMIT 50000`,
      database
    );
    return res.data || [];
  }
}
