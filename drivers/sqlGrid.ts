import { qualifyTable, quoteIdent, type ApplyMutationsRequest, type RowMutation } from '../sdk/driver';

// Reserve all original labels before assigning suffixes so e.g. a real "id (2)" is never hidden.
export function uniqueLabels(names: string[]) {
  const reserved = new Set(names);
  const next = new Map<string, number>();
  return names.map(name => {
    let n = next.get(name);
    if (!n) { next.set(name, 2); return name; }
    let label: string;
    do { label = name + ' (' + n++ + ')'; } while (reserved.has(label));
    next.set(name, n);
    reserved.add(label);
    return label;
  });
}

export function namedRow(labels: string[], values: unknown[]) {
  if (labels.length !== values.length) throw Error('查询返回的列数与数据不一致。');
  return Object.fromEntries(labels.map((name, i) => [name, values[i]]));
}

type Engine = 'mysql' | 'postgresql' | 'sqlite' | 'mssql';
type Values = Record<string, unknown>;

function entries(value: unknown): [string, unknown][] {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw Error('变更缺少原值或字段。');
  return Object.entries(value as Values);
}

/** One parameterized compare-and-write statement. The caller must verify its row count before commit. */
function compile(req: ApplyMutationsRequest, m: RowMutation, engine: Engine) {
  const target = qualifyTable(req.table, engine, req.database, req.schema);
  const args: (string | number | boolean | null | Date | Buffer)[] = [];
  const quote = (name: string) => quoteIdent(name, engine);
  function bind(value: unknown) {
    if (!(value === null || typeof value === 'string' || typeof value === 'boolean' ||
        (typeof value === 'number' && Number.isFinite(value)) || value instanceof Date || Buffer.isBuffer(value))) {
      throw Error('无效的字段值。');
    }
    const n = args.push(engine === 'sqlite' && typeof value === 'boolean' ? Number(value) : value);
    return engine === 'postgresql' ? '$' + n : engine === 'mssql' ? '@p' + n : '?';
  }
  function match([name, value]: [string, unknown]) {
    const column = quote(name);
    if (value === null) return column + ' IS NULL';
    const param = bind(value);
    if (typeof value === 'string') {
      if (engine === 'mysql') return 'BINARY ' + column + ' = BINARY ' + param;
      if (engine === 'sqlite') return column + ' COLLATE BINARY = ' + param;
      if (engine === 'mssql') return 'CONVERT(varbinary(max), CONVERT(nvarchar(max), ' + column + ')) = CONVERT(varbinary(max), ' + param + ')';
    }
    return column + ' = ' + param;
  }
  if (m.type === 'insert') {
    const cells = entries(m.values);
    const sql = 'INSERT INTO ' + target + (cells.length
      ? ' (' + cells.map(([k]) => quote(k)).join(', ') + ') VALUES (' + cells.map(([,v]) => bind(v)).join(', ') + ')'
      : engine === 'mysql' ? ' () VALUES ()' : ' DEFAULT VALUES');
    return { sql, args };
  }
  const keys = entries(m.primaryKeys);
  if (!keys.length || keys.some(([, v]) => v == null)) throw Error('缺少主键。');
  const original = entries('originalValues' in m ? m.originalValues : undefined);
  if (original.some(([name]) => Object.hasOwn(m.primaryKeys, name))) throw Error('不能修改主键。');
  let sql: string;
  if (m.type === 'update') {
    const changed = entries(m.changes);
    if (!changed.length || original.length !== changed.length || original.some(([k]) => !Object.hasOwn(m.changes, k))) {
      throw Error('变更字段与原值不匹配。');
    }
    sql = 'UPDATE ' + target + ' SET ' + changed.map(([k,v]) => quote(k) + ' = ' + bind(v)).join(', ');
  } else if (m.type === 'delete') sql = 'DELETE FROM ' + target;
  else throw Error('无效的变更操作。');
  sql += ' WHERE ' + [...keys, ...original].map(match).join(' AND ');
  return { sql, args };
}

export function compileBatch(req: ApplyMutationsRequest, engine: Engine) {
  if (!req.mutations.length) throw Error('没有需要提交的变更。');
  return req.mutations.map(m => compile(req, m, engine));
}

export function expectOne(count: number | null, index: number) {
  if (count !== 1) throw Error('第 ' + (index + 1) + ' 项变更匹配 ' + (count ?? '未知数量的') + ' 行，可能存在数据冲突，请核对原值。');
  return 1;
}

export function failedBatch(err: unknown, executedStatements: string[] = []) {
  return { success: false, executedStatements, affectedRows: 0, error: err instanceof Error ? err.message : String(err) };
}
