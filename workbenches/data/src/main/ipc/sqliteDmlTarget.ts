import type { SqlAdapter } from '@host/sdk/adapter';
import { assertReadOnlySql } from '@host/sdk/readOnlySql';

const cancelled = '已取消影响预览。';
const invalidDatabase = '无法核实当前 SQLite 主库，请重新选择数据库。';
const invalidTable = '无法核实 SQLite 主库基表，请核对表名、大小写和同名临时表或视图。';

// This label is also used in approvals and SQL history. Accept the connector's
// single display name verbatim, never a path, URI or user-provided abbreviation.
function displayName(name: unknown): name is string {
  return typeof name === 'string' && name.length <= 255 && name === name.trim() &&
    /^[\p{L}\p{M}\p{N} _.()（）-]+$/u.test(name) && !/^\.+$|--/.test(name);
}

export async function sqliteDmlTarget(adapter: SqlAdapter, requested: string, signal: AbortSignal): Promise<string> {
  try {
    signal.throwIfAborted();
    const catalog = adapter.capabilities?.['sql.catalog-search'];
    if (typeof catalog !== 'function') throw Error();
    const result = await catalog({ action: 'databases' }, signal);
    signal.throwIfAborted();
    if (result.kind !== 'names' || !Array.isArray(result.names) || result.names.length !== 1) throw Error();
    const [name] = result.names;
    if (!displayName(name) || (requested !== 'main' && requested !== name)) throw Error();
    return name;
  } catch {
    throw Error(signal.aborted ? cancelled : invalidDatabase);
  }
}

// sqlite_schema also labels virtual and shadow tables as 'table'. Use the
// read-only table_list function to distinguish them without probing BEGIN.
const baseTable = "SELECT name AS cb_name FROM main.pragma_table_list(?) WHERE schema='main' " +
  "AND type='table' AND name=? COLLATE BINARY AND NOT EXISTS " +
  "(SELECT 1 FROM temp.sqlite_schema WHERE type IN ('table','view') AND name=? COLLATE NOCASE) LIMIT 1";

export async function verifySqliteDmlTable(adapter: SqlAdapter, database: string, table: string,
  signal: AbortSignal): Promise<void> {
  try {
    signal.throwIfAborted();
    const catalog = adapter.capabilities?.['sql.catalog-search'];
    const read = adapter.capabilities?.['sql.bound-query'];
    if (!displayName(database) || typeof table !== 'string' || !/^[A-Za-z_][A-Za-z0-9_]{0,62}$/.test(table) ||
        /^sqlite_/i.test(table) || typeof catalog !== 'function' || typeof read !== 'function') throw Error();
    const result = await catalog({ action: 'resolve', database, name: table, type: 'table' }, signal);
    signal.throwIfAborted();
    if (result.kind !== 'objects' || !Array.isArray(result.items) || result.items.length !== 1 ||
        result.hasMore !== false) throw Error();
    const [item] = result.items;
    if (item.database !== database || item.name !== table || item.type !== 'table' ||
        item.schema !== undefined || item.column !== undefined) throw Error();

    assertReadOnlySql(baseTable, 'sqlite');
    const response = await read(baseTable, [table, table, table], database, signal);
    signal.throwIfAborted();
    const [set] = response.results;
    if (response.hasError || response.results.length !== 1 || set.error || set.cancelled ||
        set.rowCount !== 1 || set.rows.length !== 1 || set.rows[0].cb_name !== table) throw Error();
  } catch {
    throw Error(signal.aborted ? cancelled : invalidTable);
  }
}
