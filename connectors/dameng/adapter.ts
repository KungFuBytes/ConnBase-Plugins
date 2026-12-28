import {
  assertReadOnlySql,
  buildDDLStatements,
  buildMutationSql,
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
import dmdb, { type Connection as DmConnection, type Pool as DmPool } from 'dmdb';

const SYSTEM_DM_SCHEMAS = new Set([
  'SYS',
  'SYSTEM',
  'SYSAUDITOR',
  'SYSSSO',
  'CTISYS',
  'SYSJOB',
  'SYSGEO',
  'SYSGEO2',
]);

export class DamengAdapter implements SqlAdapter {
  readonly kind = 'sql' as const;
  private pool: DmPool | null = null;
  private readonly readOnly: boolean;

  constructor(
    private readonly config: ConnectionConfig,
    private readonly effectiveHost: string,
    private readonly effectivePort: number
  ) {
    this.readOnly = Boolean(config.readOnly);
  }

  async connect(): Promise<void> {
    const user = this.config.username || 'SYSDBA';
    const password = this.config.password || 'SYSDBA';
    const host = this.effectiveHost || '127.0.0.1';
    const port = this.effectivePort || 5236;
    const schemaParam = this.config.database
      ? `?schema=${encodeURIComponent(this.config.database)}`
      : '';

    const createdPool = (await dmdb.createPool({
      connectString: `dm://${encodeURIComponent(user)}:${encodeURIComponent(password)}@${host}:${port}${schemaParam}`,
      poolMax: 6,
      poolMin: 1,
    })) as unknown as DmPool;
    this.pool = createdPool;

    const conn = await createdPool.getConnection();
    await conn.close();
  }

  async disconnect(): Promise<void> {
    if (this.pool) {
      await this.pool.close(0).catch(() => {});
      this.pool = null;
    }
  }

  private async withConn<T>(fn: (conn: DmConnection) => Promise<T>): Promise<T> {
    if (!this.pool) throw new Error('达梦数据库连接未激活。');
    const conn = await this.pool.getConnection();
    try {
      return await fn(conn);
    } finally {
      await conn.close().catch(() => {});
    }
  }

  async ping(): Promise<{ version: string; latencyMs: number }> {
    const start = performance.now();
    return this.withConn(async (conn) => {
      let version = 'Dameng DM8';
      try {
        const res = await conn.execute<Record<string, unknown>>(
          'SELECT BANNER FROM V$VERSION WHERE ROWNUM = 1',
          [],
          { outFormat: dmdb.OUT_FORMAT_OBJECT }
        );
        const banner = res.rows?.[0]?.BANNER;
        if (banner) version = String(banner).trim();
      } catch {
        await conn.execute('SELECT 1 FROM DUAL');
      }
      return { version, latencyMs: Math.round(performance.now() - start) };
    });
  }

  async getSchemaTree(): Promise<DatabaseTree> {
    return this.withConn(async (conn) => {
      let schemas: string[] = [];
      if (this.config.database) {
        schemas = [this.config.database.toUpperCase()];
      } else {
        const res = await conn.execute<Record<string, unknown>>(
          `SELECT DISTINCT OWNER FROM ALL_OBJECTS WHERE OBJECT_TYPE IN ('TABLE','VIEW') ORDER BY OWNER`,
          [],
          { outFormat: dmdb.OUT_FORMAT_OBJECT }
        );
        schemas = (res.rows || [])
          .map((r) => String(r.OWNER ?? r.owner ?? ''))
          .filter((s) => s && !SYSTEM_DM_SCHEMAS.has(s.toUpperCase()));
      }

      const databases: DatabaseTree['databases'] = [];
      for (const owner of schemas) {
        const escOwner = owner.replace(/'/g, "''");
        const tblRes = await conn.execute<Record<string, unknown>>(
          `SELECT TABLE_NAME, NUM_ROWS FROM ALL_TABLES WHERE OWNER = '${escOwner}' ORDER BY TABLE_NAME`,
          [],
          { outFormat: dmdb.OUT_FORMAT_OBJECT }
        );
        const viewRes = await conn.execute<Record<string, unknown>>(
          `SELECT VIEW_NAME FROM ALL_VIEWS WHERE OWNER = '${escOwner}' ORDER BY VIEW_NAME`,
          [],
          { outFormat: dmdb.OUT_FORMAT_OBJECT }
        );

        const tables: TableMeta[] = (tblRes.rows || []).map((r) => ({
          name: String(r.TABLE_NAME ?? r.table_name),
          type: 'table',
          schema: owner,
          rowCount:
            r.NUM_ROWS !== null && r.NUM_ROWS !== undefined ? Number(r.NUM_ROWS) : undefined,
        }));
        const views: TableMeta[] = (viewRes.rows || []).map((r) => ({
          name: String(r.VIEW_NAME ?? r.view_name),
          type: 'view',
          schema: owner,
        }));
        databases.push({ name: owner, tables, views });
      }

      return { databases };
    });
  }

  async getTableStructure(
    database: string,
    table: string,
    schema?: string
  ): Promise<TableStructure> {
    const owner = (schema || database).replace(/'/g, "''");
    const tbl = table.replace(/'/g, "''");

    return this.withConn(async (conn) => {
      const colRes = await conn.execute<Record<string, unknown>>(
        `SELECT COLUMN_NAME, DATA_TYPE, DATA_LENGTH, DATA_PRECISION, DATA_SCALE, NULLABLE, DATA_DEFAULT
         FROM ALL_TAB_COLUMNS
         WHERE OWNER = '${owner}' AND TABLE_NAME = '${tbl}'
         ORDER BY COLUMN_ID`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );

      const pkRes = await conn.execute<Record<string, unknown>>(
        `SELECT cols.COLUMN_NAME
         FROM ALL_CONSTRAINTS cons
         JOIN ALL_CONS_COLUMNS cols
           ON cons.CONSTRAINT_NAME = cols.CONSTRAINT_NAME AND cons.OWNER = cols.OWNER
         WHERE cons.OWNER = '${owner}' AND cons.TABLE_NAME = '${tbl}' AND cons.CONSTRAINT_TYPE = 'P'`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );
      const pkSet = new Set((pkRes.rows || []).map((r) => String(r.COLUMN_NAME ?? r.column_name)));

      const columns: ColumnMeta[] = (colRes.rows || []).map((r) => {
        const baseType = String(r.DATA_TYPE ?? 'VARCHAR');
        let fullType = baseType;
        if (/CHAR|VARCHAR/i.test(baseType) && r.DATA_LENGTH) {
          fullType = `${baseType}(${r.DATA_LENGTH})`;
        } else if (/NUMBER|DEC|NUMERIC/i.test(baseType) && r.DATA_PRECISION) {
          fullType = `${baseType}(${r.DATA_PRECISION},${r.DATA_SCALE ?? 0})`;
        }
        const name = String(r.COLUMN_NAME ?? r.column_name);
        return {
          name,
          type: fullType,
          nullable: String(r.NULLABLE ?? 'Y') === 'Y',
          defaultValue:
            r.DATA_DEFAULT === null || r.DATA_DEFAULT === undefined
              ? null
              : String(r.DATA_DEFAULT).trim(),
          primaryKey: pkSet.has(name),
        };
      });

      const idxRes = await conn.execute<Record<string, unknown>>(
        `SELECT i.INDEX_NAME, i.UNIQUENESS, c.COLUMN_NAME
         FROM ALL_INDEXES i
         JOIN ALL_IND_COLUMNS c ON i.INDEX_NAME = c.INDEX_NAME AND i.OWNER = c.INDEX_OWNER
         WHERE i.TABLE_OWNER = '${owner}' AND i.TABLE_NAME = '${tbl}'
         ORDER BY i.INDEX_NAME, c.COLUMN_POSITION`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );
      const idxMap = new Map<string, IndexMeta>();
      for (const r of idxRes.rows || []) {
        const idxName = String(r.INDEX_NAME ?? r.index_name);
        const colName = String(r.COLUMN_NAME ?? r.column_name);
        const existing = idxMap.get(idxName);
        if (existing) {
          existing.columns.push(colName);
        } else {
          idxMap.set(idxName, {
            name: idxName,
            columns: [colName],
            unique: String(r.UNIQUENESS ?? '').toUpperCase() === 'UNIQUE',
          });
        }
      }

      const fkRes = await conn.execute<Record<string, unknown>>(
        `SELECT a.CONSTRAINT_NAME, a.COLUMN_NAME, c_pk.TABLE_NAME AS REF_TABLE, b.COLUMN_NAME AS REF_COLUMN
         FROM ALL_CONS_COLUMNS a
         JOIN ALL_CONSTRAINTS c ON a.OWNER = c.OWNER AND a.CONSTRAINT_NAME = c.CONSTRAINT_NAME
         JOIN ALL_CONSTRAINTS c_pk ON c.R_OWNER = c_pk.OWNER AND c.R_CONSTRAINT_NAME = c_pk.CONSTRAINT_NAME
         JOIN ALL_CONS_COLUMNS b ON c_pk.OWNER = b.OWNER AND c_pk.CONSTRAINT_NAME = b.CONSTRAINT_NAME AND a.POSITION = b.POSITION
         WHERE c.CONSTRAINT_TYPE = 'R' AND a.OWNER = '${owner}' AND a.TABLE_NAME = '${tbl}'`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );
      const foreignKeys: ForeignKeyMeta[] = (fkRes.rows || []).map((r) => ({
        name: String(r.CONSTRAINT_NAME ?? ''),
        column: String(r.COLUMN_NAME ?? ''),
        referencedTable: String(r.REF_TABLE ?? ''),
        referencedColumn: String(r.REF_COLUMN ?? ''),
      }));

      let ddl = '';
      try {
        const ddlRes = await conn.execute<Record<string, unknown>>(
          `SELECT DBMS_METADATA.GET_DDL('TABLE', '${tbl}', '${owner}') AS DDL_TEXT FROM DUAL`,
          [],
          { outFormat: dmdb.OUT_FORMAT_OBJECT }
        );
        ddl = String(ddlRes.rows?.[0]?.DDL_TEXT ?? '');
      } catch {
        const colLines = columns.map(
          (c) => `  ${quoteIdent(c.name, 'dameng')} ${c.type}${c.nullable ? '' : ' NOT NULL'}`
        );
        ddl = `CREATE TABLE ${qualifyTable(table, 'dameng', database, schema)} (\n${colLines.join(',\n')}\n);`;
      }

      return {
        database,
        schema: schema || database,
        table,
        columns,
        indexes: Array.from(idxMap.values()),
        foreignKeys,
        ddl,
      };
    });
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const start = performance.now();
    const target = qualifyTable(req.table, 'dameng', req.database, req.schema);
    const structure = await this.getTableStructure(req.database, req.table, req.schema);
    const whereSql = req.whereClause?.trim() ? ` WHERE ${req.whereClause.trim()}` : '';
    const orderSql = req.sortColumn
      ? ` ORDER BY ${quoteIdent(req.sortColumn, 'dameng')} ${req.sortDirection === 'DESC' ? 'DESC' : 'ASC'}`
      : '';
    const offset = Math.max(0, (req.page - 1) * req.pageSize);
    const dataSql = `SELECT * FROM ${target}${whereSql}${orderSql} LIMIT ${req.pageSize} OFFSET ${offset}`;
    if (this.readOnly) assertReadOnlySql(dataSql,'dameng');

    return this.withConn(async (conn) => {
      const cntRes = await conn.execute<Record<string, unknown>>(
        `SELECT COUNT(*) AS TOTAL FROM ${target}${whereSql}`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );
      const totalRows = Number(cntRes.rows?.[0]?.TOTAL ?? cntRes.rows?.[0]?.total ?? 0);
      const dataRes = await conn.execute<Record<string, unknown>>(dataSql, [], {
        outFormat: dmdb.OUT_FORMAT_OBJECT,
      });

      return {
        columns: structure.columns,
        rows: (dataRes.rows || []) as Record<string, unknown>[],
        totalRows,
        page: req.page,
        pageSize: req.pageSize,
        durationMs: Math.round(performance.now() - start),
        executedSql: dataSql,
      };
    });
  }

  async executeQuery(sql: string, database?: string): Promise<QueryExecutionResponse> {
    const statements = splitSqlStatements(sql);
    const results: QueryResultSet[] = [];
    const totalStart = performance.now();
    let hasError = false;

    await this.withConn(async (conn) => {
      if (database) {
        await conn
          .execute(`SET SCHEMA ${quoteIdent(database, 'dameng')}`)
          .catch(() => {});
      }

      for (const stmtSql of statements) {
        const start = performance.now();
        try {
          if (this.readOnly) assertReadOnlySql(stmtSql,'dameng');
          const res = await conn.execute<Record<string, unknown>>(stmtSql, [], {
            outFormat: dmdb.OUT_FORMAT_OBJECT,
            autoCommit: true,
          });
          const durationMs = Math.round(performance.now() - start);
          if (res.metaData && res.metaData.length > 0) {
            const rows = (res.rows || []) as Record<string, unknown>[];
            const flatMeta = (res.metaData as Array<{ name?: string } | Array<{ name?: string }>>)
              .flat()
              .filter((m): m is { name: string } => Boolean(m && m.name));
            results.push({
              sql: stmtSql,
              columns: flatMeta.map((m) => ({ name: m.name })),
              rows,
              rowCount: rows.length,
              durationMs,
              message: `${rows.length} rows returned`,
            });
          } else {
            const affected = res.rowsAffected ?? 0;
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
            error: err instanceof Error ? err.message : String(err),
          });
          break;
        }
      }
    });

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
    const statements = req.mutations.map((m) =>
      buildMutationSql(m, req.table, 'dameng', req.database, req.schema)
    );
    let affectedRows = 0;

    return this.withConn(async (conn) => {
      try {
        for (const s of statements) {
          const res = await conn.execute(s, [], { autoCommit: false });
          affectedRows += res.rowsAffected ?? 0;
        }
        await conn.commit();
        return { success: true, executedStatements: statements, affectedRows };
      } catch (err) {
        await conn.rollback().catch(() => {});
        return {
          success: false,
          executedStatements: statements,
          affectedRows: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  previewDDL(req: DDLChangeRequest): string[] {
    return buildDDLStatements({
      dialect: 'dameng',
      database: req.database,
      schema: req.schema,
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
    const statements = this.previewDDL(req);
    return this.withConn(async (conn) => {
      try {
        for (const s of statements) {
          await conn.execute(s, [], { autoCommit: true });
        }
        return { success: true, statements };
      } catch (err) {
        return {
          success: false,
          statements,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    });
  }

  async getAllRows(
    database: string,
    table: string,
    schema?: string
  ): Promise<Record<string, unknown>[]> {
    return this.withConn(async (conn) => {
      const res = await conn.execute<Record<string, unknown>>(
        `SELECT * FROM ${qualifyTable(table, 'dameng', database, schema)}`,
        [],
        { outFormat: dmdb.OUT_FORMAT_OBJECT }
      );
      return (res.rows || []) as Record<string, unknown>[];
    });
  }
}
