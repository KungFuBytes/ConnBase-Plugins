import mysql, { type Connection, type ConnectionOptions, type ResultSetHeader, type RowDataPacket } from 'mysql2/promise';
import { qualifyTable, type TableStructure } from '../../sdk/driver';
import {
  schemaDigest, schemaName, schemaType, withSchemaWork,
  type SchemaInspection, type SchemaRequest, type SqlSchemaSession,
} from '../schemaSession';

const unavailable = '无法完整核对 MySQL 基表、列、索引和约束，请检查版本、对象与权限。';
const unknown = '提交结果未知，请先核对目标表。';

const simpleNames = (names: string[]) => names.every(c => schemaName('mysql', c)) && new Set(names).size === names.length;

async function inspect(db: Connection, req: SchemaRequest): Promise<SchemaInspection> {
  const { database, table } = req;
  const target = qualifyTable(table, 'mysql', database);
  const catalog = async (sql: string) => (await db.execute<RowDataPacket[]>({ sql, timeout: 15000 }, [database, table]))[0];
  // Keep the metadata lock for the entire inspection. DDL itself implicitly commits, so
  // this lock is not a promise of atomicity between two consecutive deployment steps.
  await db.query('START TRANSACTION READ ONLY');
  const [, visible] = await db.query('SELECT * FROM ' + target + ' LIMIT 0');
  const tables = await catalog(
    'SELECT TABLE_SCHEMA,TABLE_NAME,ENGINE,TABLE_TYPE,TABLE_COLLATION,@@server_uuid AS server_id ' +
    'FROM information_schema.TABLES WHERE TABLE_SCHEMA=? AND TABLE_NAME=?');
  const info = tables[0];
  if (tables.length !== 1 || !info.server_id || info.TABLE_NAME !== table || info.TABLE_SCHEMA !== database ||
      info.ENGINE !== 'InnoDB' || info.TABLE_TYPE !== 'BASE TABLE') throw Error(unavailable);
  const [definition] = await db.query<RowDataPacket[]>('SHOW CREATE TABLE ' + target);
  const ddl = definition[0]?.['Create Table'];
  if (typeof ddl !== 'string' || !ddl.startsWith('CREATE TABLE ')) throw Error(unavailable);
  const raw = await catalog(
    'SELECT COLUMN_NAME, COLUMN_TYPE, IS_NULLABLE, COLUMN_DEFAULT, COLUMN_KEY, EXTRA, COLUMN_COMMENT, ' +
    'CHARACTER_SET_NAME, COLLATION_NAME, GENERATION_EXPRESSION FROM information_schema.COLUMNS ' +
    'WHERE TABLE_SCHEMA=? AND TABLE_NAME=? ORDER BY ORDINAL_POSITION');
  const exposed = raw.filter(c => !/\bINVISIBLE\b/i.test(String(c.EXTRA)));
  if (!raw.length || visible.length !== exposed.length || visible.some((v,i) => v.name !== exposed[i].COLUMN_NAME)) {
    throw Error(unavailable);
  }
  const [rawIndexes] = await db.query<RowDataPacket[]>('SHOW INDEX FROM ' + target);
  const groups = new Map<string, RowDataPacket[]>();
  for (const row of rawIndexes) {
    const name = String(row.Key_name);
    if (!groups.has(name)) groups.set(name, []);
    groups.get(name)!.push(row);
  }
  const foreign = await catalog(
    'SELECT k.CONSTRAINT_NAME,k.ORDINAL_POSITION,k.COLUMN_NAME,k.REFERENCED_TABLE_SCHEMA,k.REFERENCED_TABLE_NAME,' +
    'k.REFERENCED_COLUMN_NAME,r.DELETE_RULE,r.UPDATE_RULE FROM information_schema.KEY_COLUMN_USAGE k ' +
    'JOIN information_schema.REFERENTIAL_CONSTRAINTS r ON r.CONSTRAINT_SCHEMA=k.CONSTRAINT_SCHEMA ' +
    'AND r.CONSTRAINT_NAME=k.CONSTRAINT_NAME AND r.TABLE_NAME=k.TABLE_NAME ' +
    'WHERE k.TABLE_SCHEMA=? AND k.TABLE_NAME=? AND k.REFERENCED_TABLE_NAME IS NOT NULL ' +
    'ORDER BY k.CONSTRAINT_NAME,k.ORDINAL_POSITION');
  await db.rollback();

  const foreignKeys = foreign.map(r => ({
    name: String(r.CONSTRAINT_NAME), column: String(r.COLUMN_NAME), referencedSchema: String(r.REFERENCED_TABLE_SCHEMA),
    referencedTable: String(r.REFERENCED_TABLE_NAME), referencedColumn: String(r.REFERENCED_COLUMN_NAME),
    onDelete: String(r.DELETE_RULE), onUpdate: String(r.UPDATE_RULE),
  }));
  const restricted = new Set(foreignKeys.map(f => f.column));
  const addableIndexes: string[] = [];
  const keys = new Set<string>();
  const orderedIndexes: unknown[] = [];
  const indexes = [...groups.keys()].sort().map(name => {
    const parts = groups.get(name)!.sort((a,b) => Number(a.Seq_in_index) - Number(b.Seq_in_index));
    const unique = Number(parts[0].Non_unique) === 0;
    const primary = name === 'PRIMARY';
    const columns = parts.map(p => p.Column_name == null ? String(p.Expression ?? '') : String(p.Column_name));
    if (primary) for (const c of columns) keys.add(c);
    const simple = !unique && !primary && schemaName('mysql',name) && simpleNames(columns) && parts.length <= 16 &&
      parts.every((p,i) => Number(p.Seq_in_index) === i+1 && p.Index_type === 'BTREE' && p.Column_name != null &&
        p.Sub_part == null && !p.Expression && p.Collation === 'A' && p.Visible === 'YES' &&
        !p.Comment && !p.Index_comment && !foreignKeys.some(f => f.column === columns[i]) &&
        raw.some(c => c.COLUMN_NAME === columns[i] && !c.GENERATION_EXPRESSION));
    if (simple) addableIndexes.push(name);
    else for (const c of columns) restricted.add(c);
    // Cardinality changes with table data and must not invalidate a schema-only preview.
    orderedIndexes.push(parts.map(({ Cardinality: _ignored, ...metadata }) => metadata));
    return { name, columns, primary, unique, type: String(parts[0].Index_type) };
  });
  const columns = raw.map(c => ({
    name: String(c.COLUMN_NAME), type: String(c.COLUMN_TYPE), nullable: c.IS_NULLABLE === 'YES',
    defaultValue: c.COLUMN_DEFAULT === null ? null : String(c.COLUMN_DEFAULT), primaryKey: keys.has(c.COLUMN_NAME),
    autoIncrement: /auto_increment/i.test(c.EXTRA), comment: c.COLUMN_COMMENT || undefined,
  }));
  const addableColumns = columns.filter((c,i) =>
    schemaName('mysql',c.name) && schemaType('mysql',c.type) && c.nullable && c.defaultValue === null &&
    !c.primaryKey && !c.comment && !restricted.has(c.name) && !raw[i].EXTRA && !raw[i].GENERATION_EXPRESSION &&
    (!raw[i].COLLATION_NAME || raw[i].COLLATION_NAME === info.TABLE_COLLATION) &&
    !/\bCHECK\s*\(/i.test(ddl) && !rawIndexes.some(index => index.Expression)).map(c => c.name);
  const structure: TableStructure = { database, table, columns, indexes, foreignKeys, ddl: ddl + ';' };
  // InnoDB TABLE_ID needs PROCESS and may change on legitimate ALTER. This identifies
  // the catalog address, not a proof against an identical drop and recreate.
  const identity = schemaDigest('mysql', info.server_id, database, table);
  const stableDdl = ddl.replace(/(\n\) ENGINE=InnoDB) AUTO_INCREMENT=\d+\b/i, '$1');
  return { structure, identity, revision: schemaDigest(identity, info, stableDdl, raw, orderedIndexes, foreign),
    addableColumns, addableIndexes };
}

export async function mysqlSchemaSession(options: ConnectionOptions, req: SchemaRequest,
  work: Parameters<SqlSchemaSession>[1], signal: AbortSignal) {
  const db = await mysql.createConnection({ ...options, database: req.database, multipleStatements: false })
    .catch(() => { throw Error('无法建立独立的 MySQL 结构会话。'); });
  const cancel = () => db.destroy();
  let lost = false;
  db.on('error', () => { lost = true; });
  db.on('end', () => { lost = true; });
  signal.addEventListener('abort', cancel, { once: true });
  try {
    signal.throwIfAborted();
    await db.query('SET SESSION lock_wait_timeout=10').catch(() => { throw Error(unavailable); });
    let checked = false;
    const inspectTarget = async () => {
      if (lost) throw Error(unavailable);
      try {
        const snapshot = await inspect(db, req);
        checked = true;
        return snapshot;
      } catch { throw Error(unavailable); }
    };
    await withSchemaWork('mysql', req, work, signal, {
      inspect: inspectTarget,
      async execute(sql) {
        if (!checked) await inspectTarget();
        checked = false;
        signal.throwIfAborted();
        if (lost) throw Error('结构会话已断开。');
        try {
          const [result] = await db.query<ResultSetHeader>({ sql, timeout: 30000 });
          if (lost || result.warningStatus) throw Error(unknown);
        } catch (error) {
          const native = error as { errno?: number; sqlState?: string };
          if (lost || signal.aborted || !native.sqlState || !native.errno || native.sqlState.startsWith('08')) {
            throw Error(unknown);
          }
          throw Error('MySQL 未能执行结构变更，请核对目标表、权限和锁等待。');
        }
      },
    });
  } finally {
    signal.removeEventListener('abort', cancel);
    db.destroy();
  }
}
