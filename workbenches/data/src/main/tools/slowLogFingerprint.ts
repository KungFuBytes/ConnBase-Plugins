import { createHmac } from 'node:crypto';
import type { SlowLogFormat } from '@host/src/shared/types/slowLog';

const operations = new Set('SELECT INSERT UPDATE DELETE REPLACE WITH CALL CREATE ALTER DROP TRUNCATE SHOW SET EXPLAIN COPY EXECUTE BEGIN COMMIT ROLLBACK MERGE'.split(' '));
const keywords = new Set([...operations, ...'FROM WHERE IN INTO VALUES AND OR ON GROUP BY ORDER AS LIMIT HAVING JOIN LEFT RIGHT INNER OUTER OFFSET RETURNING UNION ALL DISTINCT FOR EXISTS CASE WHEN THEN ELSE END IS NOT LIKE BETWEEN ASC DESC'.split(' ')]);
const constant = new Set(['TRUE', 'FALSE', 'NULL']);
const word = /[a-zA-Z_\u0080-\uffff][\w$\u0080-\uffff]*/y;
const numeric = /(?:0[xX][\da-fA-F]+|0[bB][01]+|(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?)/y;
const dollar = /\$(?:[A-Za-z_][a-zA-Z0-9_]*)?\$/y;
const variable = /(?:\$[0-9]+|\?|:[a-zA-Z_][a-zA-Z0-9_]*)/y;
function at(re: RegExp, sql: string, i: number) {
  re.lastIndex = i;
  return re.exec(sql)?.[0];
}

/** SQL and names stay in the host. Only whitelisted tokens and a per-scan keyed digest leave it. */
export function fingerprintSql(sql: string, format: SlowLogFormat, key: Buffer) {
  const pg = format === 'postgresql';
  const tokens: string[] = [];
  const pattern: string[] = [];
  let operation = '';
  let ended = false;
  function add(token: string, visible: string) {
    tokens.push(token);
    if (pattern.length < 32) pattern.push(visible);
  }
  let i = 0;
  while (i < sql.length) {
    const ch = sql[i];
    if (/\s/.test(ch)) { i++; continue; }
    if ((!pg && ch === '#') || (sql.startsWith('--', i) && (pg || /\s/.test(sql[i+2] ?? ' ')))) {
      const newline = sql.indexOf('\n', i);
      i = newline < 0 ? sql.length : newline + 1;
      continue;
    }
    if (sql.startsWith('/*', i)) {
      if (sql[i+2] === '!' || sql.slice(i+2, i+4).toUpperCase() === 'M!') return;
      let depth = 1;
      i += 2;
      while (i < sql.length && depth) {
        if (sql.startsWith('*/', i)) { depth--; i += 2; }
        else if (pg && sql.startsWith('/*', i)) { depth++; i += 2; }
        else i++;
      }
      if (depth) return;
      continue;
    }
    if (ended || tokens.length >= 32768) return;
    if (ch === ';') { ended = true; i++; continue; }
    if (pg && ch === '$') {
      const delimiter = at(dollar, sql, i);
      if (delimiter) {
        const close = sql.indexOf(delimiter, i + delimiter.length);
        if (close < 0) return;
        i = close + delimiter.length;
        add('?', '?');
        continue;
      }
    }
    if (ch === "'" || ch === '"' || ch === '\x60') {
      const identifier = ch === '\x60' || (pg && ch === '"');
      const start = i++;
      let closed = false;
      while (i < sql.length) {
        if (sql[i] === '\\' && (!pg || (!identifier && /[eE]/.test(sql[start-1] ?? '')))) { i += 2; continue; }
        if (sql[i++] !== ch) continue;
        if (sql[i] === ch) { i++; continue; }
        closed = true;
        break;
      }
      if (!closed) return;
      if (identifier) add('id:' + sql.slice(start, i), '…');
      else add('?', '?');
      continue;
    }
    const value = at(numeric, sql, i) ?? at(variable, sql, i);
    if (value) { add('?', '?'); i += value.length; continue; }
    const name = at(word, sql, i);
    if (name) {
      i += name.length;
      const upper = name.toUpperCase();
      if (tokens.length === 0) operation = operations.has(upper) ? upper : '';
      if (constant.has(upper)) add('?', '?');
      else if (keywords.has(upper)) add(upper, upper);
      else add('id:' + (pg ? name.toLowerCase() : name), '…');
      continue;
    }
    // Never forward arbitrary punctuation, operators or vendor-specific payloads.
    add('op:' + ch, '(),.=<>+-*/'.includes(ch) ? ch : '…');
    i++;
  }
  if (!operation || (!pg && !ended)) return;
  const fingerprint = createHmac('sha256', key).update(JSON.stringify(tokens)).digest('hex').slice(0, 24);
  return { fingerprint, operation, pattern: pattern.join(' ') + (tokens.length > pattern.length ? ' …' : '') };
}
