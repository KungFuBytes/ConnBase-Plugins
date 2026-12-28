export type BoundValue = string | number | boolean | null;
type Engine = 'mysql' | 'postgresql' | 'sqlite' | 'mssql';

export const boundError = '参数化语句执行失败。请检查参数类型、约束和权限，驱动错误详情已隐藏。';
const limit = 4 * 1024 * 1024;
const invalidText = /[\0\uD800-\uDFFF]/u;
const identifier = /[a-zA-Z_0-9$\u0080-\uFFFF]/;

function reject(): never {
  throw Error('仅支持一条带有原生参数的查询或写入语句，请检查参数、占位符顺序和语法。');
}

// Validate the exact bytes sent to prepare. Never split, reassemble or substitute values into SQL.
export function validateBoundSql(sql: string, input: unknown, engine: Engine) {
  if (typeof sql !== 'string' || sql.length > limit || invalidText.test(sql) ||
      !Array.isArray(input) || !input.length || input.length > 1024) reject();
  let bytes = Buffer.byteLength(sql) + 2;
  const values: BoundValue[] = [];
  for (let i = 0; i < input.length; i++) {
    const value: unknown = input[i];
    if (typeof value === 'string') {
      if (value.length > 16384 || invalidText.test(value)) reject();
    } else if (typeof value === 'number') {
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value))) reject();
    } else if (value !== null && typeof value !== 'boolean') reject();
    bytes += Buffer.byteLength(JSON.stringify(value)) + (i ? 1 : 0);
    if (bytes > limit) reject();
    values.push(value);
  }

  const mysql = engine === 'mysql', pg = engine === 'postgresql', sqlite = engine === 'sqlite';
  const word = /[a-zA-Z_][a-zA-Z_0-9]*/y;
  const dollar = /\$(?:[a-zA-Z_][a-zA-Z_0-9]*)?\$/y;
  let depth = 0, count = 0, ended = false;
  let command = '';
  const prefix: string[] = [];
  for (let i = 0; i < sql.length;) {
    const c = sql[i];
    if (/[ \t\r\n]/.test(c)) { i++; continue; }
    if (sql.startsWith('--', i) || (mysql && c === '#')) {
      if (mysql && c === '-' && !/\s/.test(sql[i + 2] || ' ')) reject();
      while (i < sql.length && !/[\r\n]/.test(sql[i])) i++;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      const end = sql.indexOf('*/', i + 2);
      if (end < 0 || /^\/\*(?:[!+]|M!)/i.test(sql.slice(i, i + 4)) || sql.slice(i + 2, end).includes('/*')) reject();
      i = end + 2;
      continue;
    }
    if (ended) reject();
    if (!command || (prefix[0] === 'EXPLAIN' && command !== 'SELECT')) {
      word.lastIndex = i;
      const token = word.exec(sql);
      if (!token || identifier.test(sql[word.lastIndex] ?? '')) reject();
      command = token[0].toUpperCase();
      prefix.push(command);
      if (prefix[0] === 'EXPLAIN') {
        const plans = ['EXPLAIN SELECT'];
        if (pg) plans.push('EXPLAIN VERBOSE SELECT');
        if (sqlite) plans.push('EXPLAIN QUERY PLAN SELECT');
        if (engine === 'mssql' || !plans.some(p => (p+' ').startsWith(prefix.join(' ')+' '))) reject();
      } else if (!['SELECT','INSERT','UPDATE','DELETE','WITH'].includes(command) &&
        !((mysql || sqlite) && command === 'REPLACE')) reject();
      i = word.lastIndex;
      continue;
    }
    if (c === ';') { if (depth) reject(); ended = true; i++; continue; }
    if (c === "'" || c === '"' || ((mysql || sqlite) && c === '`') ||
        ((sqlite || engine === 'mssql') && c === '[')) {
      const quote = c === '[' ? ']' : c;
      for (i++; ; i++) {
        if (i >= sql.length || sql[i] === '\\') reject();
        if (sql[i] !== quote) continue;
        if (sql[i + 1] !== quote || (sqlite && quote === ']')) { i++; break; }
        i++;
      }
      continue;
    }
    if (c === '$' && pg) {
      dollar.lastIndex = i;
      const tag = dollar.exec(sql)?.[0];
      if (tag) {
        if (identifier.test(sql[i - 1])) reject();
        const end = sql.indexOf(tag, dollar.lastIndex);
        if (end < 0) reject();
        i = end + tag.length;
        continue;
      }
    }
    if (c === '?' || c === '$' || c === '@') {
      count++;
      const marker = pg ? '$' + count : engine === 'mssql' ? '@cb' + count : '?';
      if (count > values.length || !sql.startsWith(marker, i) ||
        identifier.test(sql[i - 1]) || identifier.test(sql[i + marker.length] ?? '')) reject();
      i += marker.length;
      continue;
    }
    if (pg && sql.startsWith('::', i)) { i += 2; continue; }
    if (c === ':' || c === '\\' || c === '`') reject();
    if (c === '(') depth++;
    if (c === ')' && --depth < 0) reject();
    i++;
  }
  if (count !== values.length || depth || (prefix[0] === 'EXPLAIN' && command !== 'SELECT')) reject();
  return { values, command: prefix[0] };
}
