// Structural contract for the optional signed driver capability. The pinned
// SDK exposes optional capabilities through the adapter's capability map.
type Kind = 'table' | 'view';
export type SqlCatalogRequest =
  | { action: 'databases' }
  | { action: 'schemas'; database: string }
  | { action: 'search'; database: string; schema?: string; type: Kind | 'any';
      field: 'name' | 'column'; query: string; offset: number; limit: number }
  | { action: 'resolve'; database: string; schema?: string; type: Kind; name: string };
export type SqlCatalogItem = { database: string; schema?: string; name: string; type: Kind; column?: string };
export type SqlCatalogResult = { kind: 'names'; names: string[] }
  | { kind: 'objects'; items: SqlCatalogItem[]; hasMore: boolean };
export type SqlCatalogSearch = (req: SqlCatalogRequest, signal: AbortSignal) => Promise<SqlCatalogResult>;
type Engine = 'mysql' | 'postgresql' | 'sqlite';
type Row = Record<string, unknown>;

function validText(value: unknown): value is string {
  return typeof value === 'string' && !/[\0\ud800-\udfff]/u.test(value);
}

function validName(value: unknown): value is string {
  return validText(value) && value.length > 0;
}

export function catalogRequest(engine: Engine, input: SqlCatalogRequest, database?: string): SqlCatalogRequest {
  const req = { ...input };
  const invalid = '目录查询参数无效，请核对范围、类型和分页。';
  function only(...keys: string[]) {
    if (Object.keys(req).some(k => k !== 'action' && !keys.includes(k))) throw Error(invalid);
  }
  if (req.action === 'databases') {
    only();
    return req;
  }
  if (!validName(req.database) || (database && req.database !== database)) {
    throw Error('目录查询超出当前连接的数据库范围。');
  }
  if (req.action === 'schemas') {
    only('database');
    return req;
  }
  if ((req.schema !== undefined && (engine !== 'postgresql' || !validName(req.schema))) ||
      (req.type !== 'table' && req.type !== 'view' && !(req.action === 'search' && req.type === 'any'))) {
    throw Error(invalid);
  }
  if (req.action === 'search') {
    only('database', 'schema', 'type', 'field', 'query', 'offset', 'limit');
    if (!validText(req.query) || req.query.length > 128 ||
        (req.field !== 'name' && !(req.field === 'column' && req.query.length > 0)) ||
        !Number.isSafeInteger(req.offset) || req.offset < 0 || req.offset > 1000000 ||
        !Number.isSafeInteger(req.limit) || req.limit < 1 || req.limit > 100) throw Error(invalid);
  } else if (req.action === 'resolve') {
    only('database', 'schema', 'type', 'name');
    if (!validName(req.name) || (engine === 'postgresql' && !req.schema)) throw Error(invalid);
  } else throw Error(invalid);
  return req;
}

// The only dynamic SQL literals are range-checked integers. mysql2 serializes
// JS numbers as doubles, which some MySQL servers reject in prepared LIMITs.
export function pageSql(req: Extract<SqlCatalogRequest, {action: 'search' | 'resolve'}>) {
  return req.action === 'search' ? ' LIMIT ' + (req.limit + 1) + ' OFFSET ' + req.offset : ' LIMIT 1';
}

export function catalogResult(engine: Engine, req: SqlCatalogRequest, rows: Row[]): SqlCatalogResult {
  const invalid = '目录返回了无效的对象信息。';
  if (req.action === 'databases' || req.action === 'schemas') {
    return { kind: 'names', names: rows.map(row => {
      if (!validName(row.object_name)) throw Error(invalid);
      return row.object_name;
    }) };
  }
  const limit = req.action === 'search' ? req.limit : 1;
  const items = rows.slice(0, limit).map((row): SqlCatalogItem => {
    const { object_name: name, object_type: type, schema_name: schema, column_name: column } = row;
    if (!validName(name) || (type !== 'table' && type !== 'view') ||
        (req.type !== 'any' && type !== req.type) || (req.action === 'resolve' && name !== req.name)) throw Error(invalid);
    const item: SqlCatalogItem = { database: req.database, name, type };
    if (engine === 'postgresql') {
      if (!validName(schema) || (req.schema !== undefined && schema !== req.schema)) throw Error(invalid);
      item.schema = schema;
    }
    if (req.action === 'search' && req.field === 'column') {
      if (!validName(column)) throw Error(invalid);
      item.column = column;
    }
    return item;
  });
  return { kind: 'objects', items, hasMore: rows.length > limit };
}

// Closing a socket during the initial handshake need not settle the pending
// driver's promise. Bound that phase too, always releasing the private client.
export async function networkCatalog(signal: AbortSignal, read: () => Promise<Row[]>, close: () => void) {
  let cancel!: () => void;
  const stopped = new Promise<never>((_, reject) => { cancel = () => reject(Error()); });
  const timer = setTimeout(cancel, 12000);
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    const rows = await Promise.race([read(), stopped]);
    signal.throwIfAborted();
    return rows;
  } catch {
    signal.throwIfAborted();
    throw Error('目录查询失败或超时，请检查连接和访问权限。');
  } finally {
    clearTimeout(timer);
    signal.removeEventListener('abort', cancel);
    close();
  }
}
