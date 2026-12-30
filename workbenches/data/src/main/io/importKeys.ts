import { createHash } from 'node:crypto';
import type { SchemaInspection, SqlBoundQuery, SqlSchemaSession } from '@host/sdk/adapter';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type { TransferTable } from '@host/src/shared/types/transfer';
import type { ImportTarget, ImportUniqueKey } from '@host/src/shared/types/workspace';
import { quoteIdent } from '@host/src/shared/utils/sqlUtils';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { inspectTable } from '@host/src/main/ipc/schemaPlan';

// Keep ineligible parts in each result. Dropping a prefix or generated column
// in WHERE would make the remaining subset look like a shorter unique key.
const mysql = `SELECT s.INDEX_NAME AS idx, s.SEQ_IN_INDEX AS pos, s.COLUMN_NAME AS field_name,
    CASE WHEN s.INDEX_NAME='PRIMARY' THEN 1 ELSE 0 END AS is_pk,
    CASE WHEN s.INDEX_TYPE='BTREE' AND s.SUB_PART IS NULL AND s.EXPRESSION IS NULL
      AND s.IS_VISIBLE='YES' AND s.COLLATION IN ('A','D') AND c.COLUMN_NAME IS NOT NULL
      AND c.EXTRA NOT LIKE '%INVISIBLE%' AND COALESCE(c.GENERATION_EXPRESSION,'')=''
      THEN 1 ELSE 0 END AS eligible
  FROM information_schema.STATISTICS AS s
  LEFT JOIN information_schema.COLUMNS AS c ON c.TABLE_SCHEMA=s.TABLE_SCHEMA
    AND c.TABLE_NAME=s.TABLE_NAME AND c.COLUMN_NAME=s.COLUMN_NAME
  WHERE s.TABLE_SCHEMA=? AND s.TABLE_NAME=? AND s.NON_UNIQUE=0
  ORDER BY s.INDEX_NAME,s.SEQ_IN_INDEX`;

// pg_index vectors use a zero-based subscript. INCLUDE attributes are not keys,
// although the signed schema inspection lists them after the real key columns.
const postgresql = `SELECT ix.relname AS idx, k.pos AS pos, a.attname AS field_name,
    CASE WHEN i.indisprimary THEN 1 ELSE 0 END AS is_pk, i.indnkeyatts AS nkeys, i.indnatts AS natts,
    CASE WHEN am.amname='btree' AND i.indisvalid AND i.indisready AND i.indislive AND i.indimmediate
      AND NOT i.indisexclusion AND i.indpred IS NULL AND i.indexprs IS NULL
      AND a.attnum>0 AND NOT a.attisdropped AND a.attgenerated=''
      AND i.indcollation[k.pos-1]=a.attcollation AND op.opcdefault AND ns.nspname='pg_catalog'
      THEN 1 ELSE 0 END AS eligible
  FROM pg_catalog.pg_index i
  JOIN pg_catalog.pg_class t ON t.oid=i.indrelid
  JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace
  JOIN pg_catalog.pg_class ix ON ix.oid=i.indexrelid
  JOIN pg_catalog.pg_am am ON am.oid=ix.relam
  CROSS JOIN LATERAL pg_catalog.generate_series(1,i.indnkeyatts) AS k(pos)
  LEFT JOIN pg_catalog.pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=i.indkey[k.pos-1]
  LEFT JOIN pg_catalog.pg_opclass op ON op.oid=i.indclass[k.pos-1] AND op.opcmethod=ix.relam
  LEFT JOIN pg_catalog.pg_namespace ns ON ns.oid=op.opcnamespace
  WHERE n.nspname=$1 AND t.relname=$2 AND i.indisunique
  ORDER BY ix.oid,k.pos`;

const sqlite = `SELECT i.name AS idx, x.seqno+1 AS pos, x.name AS field_name, x.coll AS collation_name,
    CASE WHEN i.origin='pk' THEN 1 ELSE 0 END AS is_pk,
    CASE WHEN x.cid>=0 AND c.hidden=0 AND c.name=x.name THEN 1 ELSE 0 END AS eligible
  FROM main.pragma_index_list(?, 'main') AS i
  JOIN main.pragma_index_xinfo(i.name, 'main') AS x ON x."key"=1
  LEFT JOIN main.pragma_table_xinfo(?, 'main') AS c ON c.cid=x.cid
  WHERE i."unique"=1 AND i.origin IN ('u','c','pk') AND i.partial=0
  ORDER BY idx, pos`;

const unavailable = '无法核实目标表的唯一键，请检查权限、表结构和当前事务后重试。';

async function query(execute: SqlBoundQuery, sql: string, args: string[], database: string) {
  const response = await execute(sql, args, database);
  const result = response.results[0];
  if (response.hasError || response.results.length !== 1 || result.error || result.cancelled ||
      result.rowCount !== result.rows.length) throw Error(unavailable);
  return result.rows;
}

const usable = (name: unknown): name is string => typeof name === 'string' && !!name.trim() &&
  !/[\0\\\ufffd\ud800-\udfff]/u.test(name);

// table_xinfo omits a column's own collation. Compile ordinary equality comparisons
// without running them. Pair each Eq with its bound parameter, never with a nearby
// instruction or a substring of CREATE TABLE. Unknown bytecode is not evidence.
async function sqliteCollations(execute: SqlBoundQuery, database: string, table: string, names: string[]) {
  const result = new Map<string, string>();
  for (let i = 0; i < names.length; i += 128) {
    const fields = names.slice(i, i + 128);
    const sql = 'EXPLAIN SELECT ' + fields.map(f => quoteIdent(f, 'sqlite') + '=?').join(',') +
      ' FROM main.' + quoteIdent(table, 'sqlite') + ' NOT INDEXED';
    const program = await query(execute, sql, fields.map(() => ''), database);
    const vars = new Map(program.filter(r => r.opcode === 'Variable').map(r => [r.p2, r.p1]));
    const comparisons = program.filter(r => r.opcode === 'Eq');
    if (vars.size !== fields.length || comparisons.length !== fields.length) continue;
    comparisons.forEach((row, n) => {
      if (vars.get(row.p1) !== n + 1) return;
      const collation = /^(BINARY|NOCASE|RTRIM)-8$/i.exec(String(row.p4));
      if (collation) result.set(fields[n], collation[1].toUpperCase());
    });
  }
  return result;
}

async function inspection(inspect: SqlSchemaSession, target: TransferTable, signal: AbortSignal) {
  signal.throwIfAborted();
  let snapshot: SchemaInspection | undefined;
  const { database, schema, table } = target;
  await inspect({ database, schema, table, write: false }, async session => {
    if (snapshot) throw Error(unavailable);
    snapshot = await inspectTable(session, target);
  }, signal);
  signal.throwIfAborted();
  if (!snapshot) throw Error(unavailable);
  return snapshot;
}

async function candidates(execute: SqlBoundQuery, engine: 'sqlite' | 'mysql' | 'postgresql',
    { database, schema, table }: TransferTable,
    snapshot: SchemaInspection, primary: string[]) {
  const rows = engine === 'sqlite' ? await query(execute, sqlite, [table, table], database)
    : engine === 'postgresql' ? await query(execute, postgresql, [schema!, table], database)
      : await query(execute, mysql, [database, table], database);
  const names = new Set(snapshot.structure.columns.map(c => c.name));
  const indexes = new Map(snapshot.structure.indexes.map(i => [i.name, i]));
  const collations = engine === 'sqlite' ? await sqliteCollations(execute, database, table,
    [...new Set(rows.filter(r => r.eligible === 1).map(r => r.field_name)
      .filter(usable).filter(f => names.has(f)))]) : undefined;
  const grouped = new Map<string, typeof rows>();
  for (const row of rows) {
    if (!usable(row.idx)) continue;
    if (!grouped.has(row.idx)) grouped.set(row.idx, []);
    grouped.get(row.idx)!.push(row);
  }
  const options: ImportUniqueKey[] = [];
  // Only an INTEGER PRIMARY KEY rowid alias has no physical primary index.
  let provedPrimary = engine === 'sqlite' && primary.length === 1 &&
    snapshot.structure.columns.some(c => c.primaryKey && c.type.toUpperCase() === 'INTEGER') &&
    !snapshot.structure.indexes.some(i => i.primary);
  for (const [index, parts] of grouped) {
    const definition = indexes.get(index);
    const fields = parts.map(p => p.field_name);
    if (!definition || (engine === 'postgresql' ?
        !parts.every(p => p.nkeys === fields.length && p.natts === definition.columns.length) :
        definition.columns.length !== fields.length) ||
        !fields.every(usable) || new Set(fields).size !== fields.length ||
        !parts.every((p, i) => p.eligible === 1 && Number(p.pos) === i + 1 && names.has(fields[i]) &&
          definition.columns[i] === fields[i] &&
          (!collations || collations.get(fields[i]) === String(p.collation_name).toUpperCase()))) continue;
    const sameAsPrimary = fields.length === primary.length && fields.every(f => primary.includes(f));
    if (definition.primary && sameAsPrimary && parts.every(p => p.is_pk === 1)) provedPrimary = true;
    if (definition.primary || sameAsPrimary || !parts.every(p => p.is_pk === 0)) continue;
    options.push({ index, fields });
  }
  if (!provedPrimary) return [];
  options.sort((a, b) => a.index < b.index ? -1 : 1);
  return options;
}

export async function importKeys(req: ImportTarget, registry: ConnectionRegistry, columns: ColumnMeta[]):
    Promise<{ options: ImportUniqueKey[]; stamp: string }> {
  const { connectionId, dbType, database, schema, tableOrCollection: table } = req;
  if (registry.getSession(connectionId).config.type !== dbType) throw Error(unavailable);
  return tableUniqueKeys({ connectionId, database, schema, table }, registry, columns, new AbortController().signal);
}

export async function tableUniqueKeys(req: TransferTable, registry: ConnectionRegistry,
    columns: ColumnMeta[], signal: AbortSignal): Promise<{ options: ImportUniqueKey[]; stamp: string }> {
  signal.throwIfAborted();
  const { connectionId, database, table } = req;
  const current = registry.getSession(connectionId);
  const dbType = current.config.type;
  const none = { options: [], stamp: '' };
  if (dbType !== 'mysql' && dbType !== 'postgresql' && dbType !== 'sqlite') return none;
  try {
    const adapter = registry.getSqlAdapter(connectionId);
    const inspect = adapter.capabilities?.['sql.schema-session'];
    const execute = adapter.capabilities?.['sql.bound-query'];
    if (typeof inspect !== 'function' || typeof execute !== 'function') return none;
    const schema = dbType === 'postgresql' ? req.schema ?? 'public' : req.schema;
    const target = { connectionId, database, schema, table };
    const snapshot = await inspection(inspect, target, signal);
    const actual = snapshot.structure.columns;
    const primary = actual.filter(c => c.primaryKey).map(c => c.name);
    if (!primary.length || !primary.every(usable)) return none;
    if (actual.length !== columns.length || actual.some((c, i) => c.name !== columns[i].name ||
        c.primaryKey !== columns[i].primaryKey)) throw Error(unavailable);
    const options = await candidates(async (sql, args, db) => {
      signal.throwIfAborted();
      return execute(sql, args, db, signal);
    }, dbType, target, snapshot, primary);
    // SQLite leases its adapter exclusively during schema inspection. Bracket the
    // bound reads with separate inspections and discard mixed or stale evidence.
    const after = await inspection(inspect, target, signal);
    if (after.identity !== snapshot.identity || after.revision !== snapshot.revision ||
        registry.getSession(connectionId) !== current || registry.getSqlAdapter(connectionId) !== adapter) {
      throw Error(unavailable);
    }
    const stamp = createHash('sha256').update(JSON.stringify([dbType, target, snapshot.identity,
      snapshot.revision, primary, options])).digest('hex');
    return { options, stamp };
  } catch {
    signal.throwIfAborted();
    throw Error(unavailable);
  }
}
