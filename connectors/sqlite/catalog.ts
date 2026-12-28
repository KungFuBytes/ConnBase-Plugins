import type { Database } from 'sql.js';
import { catalogResult, pageSql, type SqlCatalogRequest, type SqlCatalogResult } from '../../drivers/catalogSearch';

export const visibleObjects = "type IN ('table','view') AND lower(substr(name,1,7))<>'sqlite_'";

export async function sqliteCatalog(db: Database, database: string, req: SqlCatalogRequest,
  signal: AbortSignal): Promise<SqlCatalogResult> {
  signal.throwIfAborted();
  if (req.action === 'databases') return { kind: 'names', names: [database] };
  if (req.action === 'schemas') return { kind: 'names', names: [] };
  if (req.action === 'resolve') {
    // SQLite resolves unqualified names against temp before main, ignoring ASCII case.
    const check = db.prepare("SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name=? COLLATE NOCASE LIMIT 1", [req.name]);
    try {
      if (check.step()) throw Error('存在同名 SQLite 临时对象，请先清理后再打开主库对象。');
    } finally { check.free(); }
  }
  const column = req.action === 'search' && req.field === 'column';
  const values: string[] = [];
  let sql = 'SELECT t.name AS object_name, t.type AS object_type' + (column ? ', c.name AS column_name' : '') +
    ' FROM (SELECT name,type FROM main.sqlite_schema WHERE ' + visibleObjects + ') t' +
    (column ? " JOIN main.pragma_table_xinfo(t.name,'main') c ON c.hidden<>1" : '') + ' WHERE 1=1';
  if (req.type !== 'any') {
    sql += ' AND t.type=?';
    values.push(req.type);
  }
  if (req.action === 'resolve') {
    sql += ' AND t.name=? COLLATE BINARY';
    values.push(req.name);
  } else if (req.query) {
    sql += ' AND instr(lower(' + (column ? 'c.name' : 't.name') + '),lower(?))>0';
    values.push(req.query);
  }
  sql += ' ORDER BY t.name COLLATE BINARY' + (column ? ', c.cid' : '') + pageSql(req);
  const rows: Record<string, unknown>[] = [];
  const deadline = Date.now() + 10000;
  try {
    const stmt = db.prepare(sql, values);
    try {
      while (stmt.step()) {
        rows.push(stmt.getAsObject());
        if (rows.length % 32 === 0) {
          await new Promise<void>(resolve => setImmediate(resolve));
          signal.throwIfAborted();
          if (Date.now() > deadline) throw Error();
        }
      }
    } finally { stmt.free(); }
  } catch {
    signal.throwIfAborted();
    throw Error('SQLite 目录查询失败或超时，请检查对象定义。');
  }
  await new Promise<void>(resolve => setImmediate(resolve));
  signal.throwIfAborted();
  if (Date.now() > deadline) throw Error('SQLite 目录查询超时。');
  return catalogResult('sqlite', req, rows);
}
