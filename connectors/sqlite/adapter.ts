import {
  assertReadOnlySql,
  buildDDLStatements,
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
import { compileBatch, expectOne, failedBatch, namedRow, uniqueLabels } from '../../drivers/sqlGrid';
import fs from 'node:fs';
import path from 'node:path';
import initSqlJs, { type Database as SqlJsDatabase, type SqlJsStatic } from 'sql.js';
import wasmUrl from 'sql.js/dist/sql-wasm.wasm?url&inline';

let sqlJsPromise: Promise<SqlJsStatic> | null = null;

export async function loadSqlJs(): Promise<SqlJsStatic> {
  sqlJsPromise ??= initSqlJs({ wasmBinary: Buffer.from(wasmUrl.slice(wasmUrl.indexOf(',') + 1), 'base64') });
  return sqlJsPromise;
}

export class SqliteAdapter implements SqlAdapter {
  readonly capabilities = { 'sql.safe-mutations': true };
  readonly kind = 'sql' as const;
  private db: SqlJsDatabase | null = null;
  private readonly filePath: string;
  private readonly isMemory: boolean;
  private readonly readOnly: boolean;

  constructor(private readonly config: ConnectionConfig) {
    this.filePath = config.filePath || config.database || ':memory:';
    this.isMemory = this.filePath === ':memory:';
    this.readOnly = Boolean(config.readOnly);
  }

  async connect(): Promise<void> {
    const SQL = await loadSqlJs();
    if (!this.isMemory && fs.existsSync(this.filePath)) {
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
  }

  async disconnect(): Promise<void> {
    if (this.db) {
      if (!this.isMemory && !this.readOnly) {
        this.saveToDisk();
      }
      this.db.close();
      this.db = null;
    }
  }

  private ensureDb(): SqlJsDatabase {
    if (!this.db) throw new Error('SQLite database is not connected.');
    return this.db;
  }

  private saveToDisk(): void {
    if (this.isMemory || this.readOnly || !this.db) return;
    const data = this.db.export();
    fs.writeFileSync(this.filePath, Buffer.from(data));
  }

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

  async getSchemaTree(): Promise<DatabaseTree> {
    const dbName = this.isMemory ? 'memory' : path.basename(this.filePath);
    const { rows } = this.queryRows(
      `SELECT name, type FROM sqlite_master WHERE type IN ('table', 'view') AND name NOT LIKE 'sqlite_%' ORDER BY name ASC`
    );

    const tables: TableMeta[] = [];
    const views: TableMeta[] = [];

    for (const r of rows) {
      const name = String(r.name);
      const type = String(r.type) === 'view' ? 'view' : 'table';
      let rowCount: number | undefined;
      try {
        const cnt = this.queryRows(`SELECT COUNT(*) AS cnt FROM ${quoteIdent(name, 'sqlite')}`);
        rowCount = Number(cnt.rows[0]?.cnt ?? 0);
      } catch {
        rowCount = undefined;
      }
      if (type === 'view') {
        views.push({ name, type: 'view', rowCount });
      } else {
        tables.push({ name, type: 'table', rowCount });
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
    const qTable = quoteIdent(table, 'sqlite');
    const colRes = this.queryRows(`PRAGMA table_info(${qTable})`);
    const columns: ColumnMeta[] = colRes.rows.map((r) => ({
      name: String(r.name),
      type: String(r.type || 'TEXT'),
      nullable: Number(r.notnull) === 0,
      defaultValue: r.dflt_value === null || r.dflt_value === undefined ? null : String(r.dflt_value),
      primaryKey: Number(r.pk) > 0,
      autoIncrement: false,
    }));

    const ddlRes = this.queryRows(
      `SELECT sql FROM sqlite_master WHERE name = '${table.replace(/'/g, "''")}'`
    );
    const ddl = String(ddlRes.rows[0]?.sql ?? '');
    if (/AUTOINCREMENT/i.test(ddl)) {
      const pkCol = columns.find((c) => c.primaryKey);
      if (pkCol) pkCol.autoIncrement = true;
    }

    const indexes: IndexMeta[] = [];
    try {
      const idxList = this.queryRows(`PRAGMA index_list(${qTable})`);
      for (const idx of idxList.rows) {
        const idxName = String(idx.name);
        const idxInfo = this.queryRows(`PRAGMA index_info(${quoteIdent(idxName, 'sqlite')})`);
        indexes.push({
          name: idxName,
          columns: idxInfo.rows.map((c) => String(c.name)),
          unique: Number(idx.unique) === 1,
          primary: String(idx.origin) === 'pk',
        });
      }
    } catch {
      // Views have no indexes
    }

    const foreignKeys: ForeignKeyMeta[] = [];
    try {
      const fkRes = this.queryRows(`PRAGMA foreign_key_list(${qTable})`);
      for (const fk of fkRes.rows) {
        foreignKeys.push({
          name: `fk_${table}_${fk.from}`,
          column: String(fk.from),
          referencedTable: String(fk.table),
          referencedColumn: String(fk.to),
          onDelete: String(fk.on_delete ?? ''),
          onUpdate: String(fk.on_update ?? ''),
        });
      }
    } catch {
      // Views have no foreign keys
    }

    return {
      database,
      table,
      columns,
      indexes,
      foreignKeys,
      ddl: ddl ? `${ddl};` : `-- No DDL available for ${table}`,
    };
  }

  async getTableData(req: TableDataRequest): Promise<TableDataResponse> {
    const start = performance.now();
    const qTable = quoteIdent(req.table, 'sqlite');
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
        const isWrite = /^\s*(INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|REPLACE|VACUUM|REINDEX)/i.test(
          stmtSql
        );
        if(this.readOnly) {
          try {assertReadOnlySql(stmtSql,'sqlite');}
          catch {throw new Error('只读模式 (read-only) 禁止执行该语句。');}
        }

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

    if (shouldPersist && !hasError) {
      this.saveToDisk();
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
      db.run('BEGIN TRANSACTION;');
      for (const [index, command] of commands.entries()) {
        db.run(command.sql, command.args);
        statements.push(command.sql);
        affectedRows += expectOne(db.getRowsModified(), index);
      }
      db.run('COMMIT;');
      this.saveToDisk();
      return { success: true, executedStatements: statements, affectedRows };
    } catch (err) {
      try {
        db.run('ROLLBACK;');
      } catch {
        // ignore rollback failure
      }
      return {
        success: false,
        executedStatements: statements,
        affectedRows: 0,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  previewDDL(req: DDLChangeRequest): string[] {
    if (!req.isNewTable) {
      const modified = req.columns.filter(c => c.status === 'modified');
      if (modified.length) {
        const info = this.queryRows('PRAGMA table_info(' + quoteIdent(req.table, 'sqlite') + ')');
        const master = this.queryRows("SELECT sql FROM sqlite_master WHERE type='table' AND name='" + req.table.replace(/'/g, "''") + "'");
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
    });
  }

  async applyDDL(
    req: DDLChangeRequest
  ): Promise<{ success: boolean; statements: string[]; error?: string }> {
    if (this.readOnly) {
      return { success: false, statements: [], error: 'Connection is in read-only mode.' };
    }
    const db = this.ensureDb();
    let statements;
    try { statements = this.previewDDL(req); }
    catch (err) { return { success: false, statements: [], error: err instanceof Error ? err.message : String(err) }; }
    if (statements.length === 0) {
      return { success: false, statements: [], error: '没有可执行的结构变更。' };
    }

    try {
      db.run('BEGIN TRANSACTION;');
      for (const s of statements) {
        db.run(s);
      }
      db.run('COMMIT;');
      this.saveToDisk();
      return { success: true, statements };
    } catch (err) {
      try {
        db.run('ROLLBACK;');
      } catch {
        // ignore
      }
      return {
        success: false,
        statements,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  }

  async getAllRows(_database: string, table: string): Promise<Record<string, unknown>[]> {
    const { rows } = this.queryRows(`SELECT * FROM ${quoteIdent(table, 'sqlite')}`);
    return rows;
  }
}
