type Engine = 'mysql' | 'postgresql' | 'mssql';
type Token = { kind: 'word' | 'quoted' | 'value' | 'operator' | 'parameter'; text: string };
export type ManualStatement = { command: 'SELECT' | 'INSERT' | 'UPDATE' | 'DELETE'; table?: string };

function reject(): never {
  throw Error('手动事务仅支持一条简单的 SELECT、INSERT、UPDATE 或 DELETE，请检查语法、表名和函数。');
}

// Positive grammar only. Do not split and forward the first part of a script.
// Reject escapes whose interpretation depends on server options and all comment forms.
function tokenize(sql: string, engine: Engine, boundCount: number) {
  if (typeof sql !== 'string' || sql.includes('\0')) reject();
  const tokens: Token[] = [];
  const identifierQuote = engine === 'mysql' ? '`' : '"';
  const word = /[A-Za-z_][A-Za-z_0-9]*/y;
  const number = /\d+(?:\.\d+)?(?:[eE][+-]?\d+)?/y;
  const operator = /<=|>=|<>|!=|[(),.*+%=<>\/-]/y;
  let i = 0, bound = 0;
  while (i < sql.length) {
    const c = sql[i];
    if (/[ \r\n\t]/.test(c)) { i++; continue; }
    if (c === ';' && /^[ \r\n\t]*$/.test(sql.slice(i + 1))) break;
    if (sql.startsWith('--', i) || sql.startsWith('/*', i)) reject();
    if (c === '?' || c === '$' || c === '@') {
      const marker = engine === 'mysql' ? '?' : engine === 'postgresql' ? '$' + (bound + 1) : '@cb' + (bound + 1);
      if (++bound > boundCount || !sql.startsWith(marker, i)) reject();
      tokens.push({ kind: 'parameter', text: marker });
      i += marker.length;
      continue;
    }
    if (c === "'" || c === identifierQuote || (engine === 'mssql' && c === '[')) {
      const quote = c === '[' ? ']' : c;
      const start = ++i;
      for (;;) {
        if (i >= sql.length || sql[i] === '\\') reject();
        if (sql[i] !== quote) { i++; continue; }
        if (sql[i + 1] !== quote) break;
        i += 2;
      }
      const raw = sql.slice(start, i++);
      if (c !== "'" && (!raw || raw.includes('.') || /[\r\n]/.test(raw))) reject();
      tokens.push(c === "'" ? { kind: 'value', text: '' } : { kind: 'quoted', text: raw.replaceAll(quote + quote, quote) });
      continue;
    }
    word.lastIndex = number.lastIndex = operator.lastIndex = i;
    const match = word.exec(sql) ?? number.exec(sql) ?? operator.exec(sql);
    if (!match) reject();
    const text = match[0];
    tokens.push({ kind: word.lastIndex ? 'word' : number.lastIndex ? 'value' : 'operator', text });
    i += text.length;
  }
  if (bound !== boundCount) reject();
  return tokens;
}

const reserved = new Set((
  'SELECT INSERT UPDATE DELETE SET FROM AS WHERE OR AND NOT NULL TRUE FALSE IN IS LIKE ORDER BY ASC DESC LIMIT OFFSET ' +
  'INTO VALUES RETURNING JOIN LEFT RIGHT INNER OUTER CROSS USING UNION WITH FOR ALL DISTINCT ON LOCK TABLE CALL EXEC ' +
  'LOAD OUTFILE DUMPFILE CREATE ALTER DROP TRUNCATE REPLACE BEGIN END ROLLBACK COMMIT START TRANSACTION PREPARE SAVEPOINT ' +
  'RELEASE GRANT REVOKE COPY MERGE DO VACUUM ANALYZE SHOW USE EXPLAIN HANDLER FLUSH KILL PROCEDURE FUNCTION DEFAULT ' +
  'DELAYED LOW_PRIORITY HIGH_PRIORITY IGNORE ONLY PARTITION TEMPORARY'
).split(' '));

/** A single-table subset. No nested selects, session variables, DDL, routines, casts or compound statements. */
export function manualStatement(sql: string, engine: Engine, database: string, boundCount = 0): ManualStatement {
  const tokens = tokenize(sql, engine, boundCount);
  let i = 0;
  const at = () => tokens[i];
  const keyword = () => at()?.kind === 'word' ? at().text.toUpperCase() : at()?.kind === 'operator' ? at().text : '';
  function take(...choices: string[]) {
    if (!choices.includes(keyword())) return false;
    i++;
    return true;
  }
  function need(text: string) { if (!take(text)) reject(); }
  function name() {
    const token = at();
    if (token?.kind !== 'quoted' && (token?.kind !== 'word' || reserved.has(keyword()))) reject();
    i++;
    return token.text;
  }
  function table() {
    const first = name();
    if (!take('.')) return first;
    if (engine === 'mysql' && first !== database) throw Error('手动事务不能跨数据库访问。');
    return name();
  }
  function list(item: () => void) {
    item();
    while (take(',')) item();
  }
  function literal() {
    if (take('NULL', 'TRUE', 'FALSE')) return;
    if (at()?.kind === 'parameter') { i++; return; }
    const signed = take('+', '-');
    if (at()?.kind !== 'value' || (signed && !at().text)) reject();
    i++;
  }
  function atom() {
    if (at()?.kind === 'value' || at()?.kind === 'parameter' || ['+', '-', 'TRUE', 'FALSE', 'NULL'].includes(keyword())) literal();
    else name();
  }
  function expression() {
    atom();
    while (take('+', '-', '/', '*', '%')) atom();
  }
  function predicate(depth = 0) {
    if (depth > 32) reject();
    do {
      if (take('(')) { predicate(depth + 1); need(')'); continue; }
      expression();
      if (take('IS')) { take('NOT'); need('NULL'); }
      else if (take('IN')) { need('('); list(literal); need(')'); }
      else if (take('=', '<>', '!=', '>', '<', '>=', '<=', 'LIKE')) expression();
      else reject();
    } while (take('AND', 'OR'));
  }
  function projected() {
    if (take('*')) return;
    if (tokens[i + 1]?.kind === 'operator' && tokens[i + 1].text === '(' && take('COUNT', 'SUM', 'AVG', 'MAX', 'MIN')) {
      need('(');
      if (!take('*')) name();
      need(')');
    } else expression();
    if (take('AS')) name();
  }
  function integer() {
    if (at()?.kind !== 'parameter' && (at()?.kind !== 'value' || !/^\d+$/.test(at().text))) reject();
    i++;
  }
  const command = keyword();
  let target: string | undefined;
  if (take('SELECT')) {
    take('DISTINCT');
    if (engine === 'mssql' && take('TOP')) { need('('); integer(); need(')'); }
    list(projected);
    if (take('FROM')) target = table();
  } else if (take('INSERT')) {
    need('INTO');
    target = table();
    if (take('(')) { list(name); need(')'); }
    need('VALUES');
    list(() => { need('('); list(literal); need(')'); });
  } else if (take('UPDATE')) {
    target = table();
    need('SET');
    list(() => { name(); need('='); expression(); });
  } else if (take('DELETE')) {
    need('FROM');
    target = table();
  } else reject();
  if (command !== 'INSERT' && take('WHERE')) predicate();
  if (command === 'SELECT') {
    if (take('ORDER')) { need('BY'); list(() => { name(); take('ASC', 'DESC'); }); }
    if (engine !== 'mssql' && take('LIMIT')) {
      integer();
      if (take('OFFSET')) integer();
    }
  } else if (engine === 'postgresql' && take('RETURNING')) list(projected);
  if (i !== tokens.length) reject();
  return { command: command as ManualStatement['command'], table: target };
}
