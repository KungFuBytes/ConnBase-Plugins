import type { Client } from 'pg';
import { buildDDLStatements, qualifyTable, type DDLChangeRequest, type TableStructure } from '../../sdk/driver';
import { schemaDigest, schemaName, schemaType, withSchemaWork,
  type SchemaInspection, type SchemaRequest, type SqlSchemaSession } from '../schemaSession';

const invalidIndex = '只能删除指定 Schema 和表下实际存在的非约束索引。';

// Never rely on search_path or silently truncate a quoted identifier to NAMEDATALEN.
function designerName(name: string) {
  if (typeof name !== 'string' || !name.trim() || /[\0\ud800-\udfff]/u.test(name) || Buffer.byteLength(name) > 63) {
    throw Error('表、Schema 或索引名称无效。');
  }
  return name;
}

function removedIndexes(req: DDLChangeRequest) {
  return (req.indexes ?? []).filter(i => i.status === 'deleted');
}

export function designerStatements(req: DDLChangeRequest): string[] {
  const schema = designerName(req.schema ?? 'public');
  const table = designerName(req.table);
  const removed = removedIndexes(req);
  if (req.isNewTable && removed.length) throw Error(invalidIndex);
  // Drop explicitly selected indexes before DROP COLUMN can remove them implicitly.
  return [
    ...removed.map(i => 'DROP INDEX ' + qualifyTable(designerName(i.name), 'postgresql', req.database, schema)),
    ...buildDDLStatements({ dialect: 'postgresql', database: req.database, schema, table,
      isNewTable: req.isNewTable, columns: req.columns, indexes: req.indexes?.filter(i => i.status !== 'deleted') }),
  ];
}

export async function runDesignerDDL(db: Client, req: DDLChangeRequest, statements: string[], signal: AbortSignal) {
  const removed = removedIndexes(req);
  const oids: number[] = [];
  if (removed.length) {
    const schema = req.schema ?? 'public';
    const target = qualifyTable(req.table, 'postgresql', req.database, schema);
    await db.query("SET LOCAL lock_timeout = '5s'");
    await db.query('LOCK TABLE ONLY ' + target + ' IN ACCESS EXCLUSIVE MODE');
    for (const index of removed) {
      signal.throwIfAborted();
      const { rows } = await db.query(`
        SELECT idx.oid FROM pg_catalog.pg_namespace n
        JOIN pg_catalog.pg_class t ON t.relnamespace=n.oid
        JOIN pg_catalog.pg_index i ON i.indrelid=t.oid
        JOIN pg_catalog.pg_class idx ON idx.oid=i.indexrelid AND idx.relnamespace=n.oid
        WHERE n.nspname=$1 AND t.relname=$2 AND idx.relname=$3
          AND NOT i.indisprimary AND NOT i.indisexclusion
          AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_constraint c WHERE c.conindid=idx.oid)`,
      [schema, req.table, index.name]);
      if (rows.length !== 1) throw Error(invalidIndex);
      oids.push(rows[0].oid);
    }
  }
  for (const [position, text] of statements.entries()) {
    signal.throwIfAborted();
    // The extended protocol permits only one SQL statement per Parse.
    const query = { text, queryMode: 'extended' };
    const result = await db.query(query);
    if (position < oids.length) {
      if (result.command !== 'DROP' ||
          (await db.query('SELECT 1 FROM pg_catalog.pg_class WHERE oid=$1', [oids[position]])).rows.length) {
        throw Error(invalidIndex);
      }
    }
  }
}

async function relation(db: Client, req: SchemaRequest, lock=req.write?'AccessExclusiveLock':'AccessShareLock') {
  const { rows } = await db.query(`
    SELECT inet_server_addr()::text AS server, inet_server_port() AS port,
           d.oid AS dbid, n.oid AS namespace, t.oid, t.relfilenode, t.relowner, t.reltype, t.relam, t.relnatts,
           t.reloptions, t.relacl, t.reltablespace, t.relreplident, obj_description(t.oid, 'pg_class') AS comment
    FROM pg_class t JOIN pg_namespace n ON n.oid=t.relnamespace
    JOIN pg_database d ON d.datname=current_database()
    WHERE d.datname=$1 AND n.nspname=$2 AND t.relname=$3 AND t.relkind='r'
      AND t.relpersistence='p' AND t.reloftype=0 AND NOT t.relrowsecurity AND NOT t.relispartition
      AND NOT EXISTS (SELECT 1 FROM pg_inherits WHERE inhrelid=t.oid OR inhparent=t.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_rewrite WHERE ev_class=t.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_trigger WHERE tgrelid=t.oid AND NOT tgisinternal)
      AND EXISTS (SELECT 1 FROM pg_locks WHERE pid=pg_backend_pid() AND locktype='relation'
        AND database=d.oid AND relation=t.oid AND mode=$4 AND granted)`,
  [req.database, req.schema, req.table, lock]);
  if (rows.length !== 1) throw Error('仅支持普通持久表，不能包含继承、分区、行级安全、重写规则或用户触发器。');
  return rows[0];
}

type InspectionScope = 'all' | 'reference' | 'replace' | 'delete';

export async function postgresBatchIdentity(db:Client,req:SchemaRequest) {
  const result=await inspectTable(db,req,undefined,'all',req.write?'ShareRowExclusiveLock':'AccessShareLock');
  return result.revision;
}

async function inspectTable(db: Client, req: SchemaRequest, expected: number|undefined, scope: InspectionScope,
  lock?:string): Promise<SchemaInspection> {
  const rel = await relation(db, req, lock);
  const oid=rel.oid;
  if (!Number.isInteger(oid) || (expected!==undefined && oid!==expected)) throw Error('目标表身份已改变。');
  // Use catalog types and attnums instead of parsing SQL or guessing a primary key by its name.
  const { rows: attrs } = await db.query(`
    SELECT a.attnum, a.attname, a.atttypid, a.atttypmod, a.attcollation, a.attidentity, a.attgenerated,
           a.attnotnull, a.attstorage, a.attoptions, a.attacl, a.attstattarget, a.atthasmissing,
           to_jsonb(a)->>'attcompression' AS compression, format_type(a.atttypid,a.atttypmod) AS type,
           pg_get_expr(df.adbin,df.adrelid) AS def, col_description(a.attrelid,a.attnum) AS comment,
           EXISTS (SELECT 1 FROM pg_index pk, unnest(pk.indkey) WITH ORDINALITY k(num,pos)
                   WHERE pk.indrelid=a.attrelid AND pk.indisprimary AND k.num=a.attnum AND k.pos<=pk.indnkeyatts) AS pk,
           (tn.nspname='pg_catalog' AND ty.typtype='b' AND a.attcollation=ty.typcollation
            AND a.attstorage=ty.typstorage AND NOT a.attnotnull AND NOT a.atthasdef AND NOT a.atthasmissing
            AND a.attidentity='' AND a.attgenerated='' AND a.attndims=0 AND a.attislocal
            AND NOT EXISTS (SELECT 1 FROM pg_constraint c
              WHERE (c.conrelid=a.attrelid AND (a.attnum=ANY(c.conkey) OR 0=ANY(c.conkey)))
                 OR (c.confrelid=a.attrelid AND a.attnum=ANY(c.confkey)))
            AND NOT EXISTS (SELECT 1 FROM pg_index ui
              WHERE ui.indrelid=a.attrelid AND (ui.indisunique OR ui.indisexclusion)
                AND (a.attnum=ANY(ui.indkey) OR EXISTS (
                  SELECT 1 FROM pg_depend dep WHERE dep.classid='pg_class'::regclass AND dep.objid=ui.indexrelid
                    AND dep.refclassid='pg_class'::regclass AND dep.refobjid=a.attrelid AND dep.refobjsubid=a.attnum)))) AS plain
    FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid JOIN pg_namespace tn ON tn.oid=ty.typnamespace
    LEFT JOIN pg_attrdef df ON df.adrelid=a.attrelid AND df.adnum=a.attnum
    WHERE a.attrelid=$1 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum`, [oid]);
  const { rows: indexes } = await db.query(`
    SELECT c.oid, c.relname, c.reloptions, c.reltablespace, am.amname, i.indisprimary, i.indisunique,
           i.indisvalid, i.indisready, i.indislive, i.indisclustered, i.indisreplident,
           i.indkey::text, i.indclass::text, i.indoption::text, i.indcollation::text,
           pg_get_indexdef(c.oid) AS definition, obj_description(c.oid,'pg_class') AS comment,
           ARRAY(SELECT COALESCE(a.attname::text, pg_get_indexdef(c.oid,k.pos::integer,false))
             FROM unnest(i.indkey) WITH ORDINALITY k(num,pos)
             LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num ORDER BY k.pos) AS names,
           (am.amname='btree' AND i.indisvalid AND i.indisready AND i.indislive AND NOT i.indisprimary
            AND NOT i.indisunique AND NOT i.indisexclusion AND NOT i.indisclustered AND NOT i.indisreplident
            AND i.indexprs IS NULL AND i.indpred IS NULL AND i.indnatts=i.indnkeyatts
            AND c.reloptions IS NULL AND c.reltablespace=0 AND NOT EXISTS (
              SELECT 1 FROM unnest(i.indkey) WITH ORDINALITY k(num,pos)
              LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
              LEFT JOIN pg_type ty ON ty.oid=a.atttypid
              LEFT JOIN pg_opclass op ON op.oid=i.indclass[k.pos::integer-1]
              WHERE k.num<=0 OR i.indoption[k.pos::integer-1]<>0 OR a.attcollation<>i.indcollation[k.pos::integer-1]
                 OR a.attcollation<>ty.typcollation OR op.opcdefault IS NOT TRUE
                 OR op.opcnamespace<>'pg_catalog'::regnamespace
                 OR pg_get_indexdef(c.oid,k.pos::integer,false)<>quote_ident(a.attname))) AS plain
    FROM pg_index i JOIN pg_class c ON c.oid=i.indexrelid JOIN pg_am am ON am.oid=c.relam
    WHERE i.indrelid=$1 ORDER BY c.oid`, [oid]);
  const { rows: constraints } = await db.query(`
    SELECT con.oid, con.conname, con.contype, con.conrelid, con.confrelid, con.conindid,
           con.convalidated, pg_get_constraintdef(con.oid) AS definition,
           src.attname AS column_name, dst.attname AS ref_col, t.relname AS ref_table, ns.nspname AS ref_schema
    FROM pg_constraint con
    LEFT JOIN LATERAL generate_subscripts(con.conkey, 1) AS k(pos) ON con.contype='f'
    LEFT JOIN pg_attribute src ON src.attrelid=con.conrelid AND src.attnum=con.conkey[k.pos]
    LEFT JOIN pg_class t ON t.oid=con.confrelid
    LEFT JOIN pg_namespace ns ON ns.oid=t.relnamespace
    LEFT JOIN pg_attribute dst ON dst.attrelid=t.oid AND dst.attnum=con.confkey[k.pos]
    WHERE con.conrelid=$1 OR con.confrelid=$1 ORDER BY con.oid, k.pos`, [oid]);
  // The public structure lists outgoing keys only. DELETE can affect children in
  // another schema, including children with internal CASCADE triggers.
  if (scope === 'delete' && (constraints.some(c => c.contype === 'f') || attrs.some(a=>a.attgenerated!==''))) {
    throw Error('所选删除不支持入站或出站外键、生成列。');
  }
  if (scope === 'replace' && (constraints.some(c => c.contype === 'f') ||
      attrs.some(a => a.attgenerated !== '' || a.attidentity !== '' || /\bnextval\s*\(/i.test(a.def ?? '')))) {
    throw Error('整表覆盖不支持入站或出站外键、生成列、标识列或序列默认值。');
  }
  const { database, schema, table } = req;
  // Catalog OIDs are only unique inside a cluster. Include the backend's address
  // (not a client's temporary SSH forward) in the digest and never return it raw.
  const identity = schemaDigest('postgresql', rel.server, rel.port, database, rel.dbid, schema, rel.namespace, table, rel.oid);
  const structure: TableStructure = {
    database, schema, table, ddl: '',
    columns: attrs.map(a => ({ name: a.attname, type: a.type, nullable: !a.attnotnull, primaryKey: a.pk,
      defaultValue: a.def, autoIncrement: Boolean(a.attidentity || a.def?.startsWith('nextval(')),
      ...(a.comment !== null && { comment: a.comment }) })),
    indexes: indexes.map(i => ({ name: i.relname, columns: i.names, unique: i.indisunique, primary: i.indisprimary })),
    foreignKeys: constraints.filter(c => c.contype === 'f' && c.conrelid === oid).map(c => ({
      name: c.conname, column: c.column_name, referencedTable: c.ref_table,
      referencedSchema: c.ref_schema, referencedColumn: c.ref_col,
    })),
  };
  // Each child adds an incoming FK. Only the parent-reference proof excludes
  // these; keep the parent's own constraints (including self-references).
  const revision = scope === 'reference'
    ? schemaDigest('postgresql-reference', identity, rel, attrs, indexes,
      constraints.filter(c => c.contype !== 'f' || c.conrelid === oid))
    : schemaDigest(identity, rel, attrs, indexes, constraints);
  return {
    structure, identity, revision,
    // Preserve internal attribute versions in the revision, but do not treat them as user options.
    addableColumns: attrs.filter(a => a.plain && !a.compression && !a.attacl && a.comment === null &&
      (!a.attoptions || a.attoptions.every((option: string) => /^pg_attver=\d+$/.test(option))) &&
      schemaName('postgresql', a.attname) && schemaType('postgresql', a.type)).map(a => a.attname),
    addableIndexes: indexes.filter(i => i.plain && i.comment === null && schemaName('postgresql', i.relname) &&
      i.names.every((name: string) => schemaName('postgresql', name)) && new Set(i.names).size === i.names.length)
      .map(i => i.relname),
  };
}

export async function lockedSchemaWork(db: Client, req: SchemaRequest, work: Parameters<SqlSchemaSession>[1],
  signal: AbortSignal, scope: InspectionScope = 'all'): Promise<void> {
  if (!req.write) await db.query('SET TRANSACTION ISOLATION LEVEL REPEATABLE READ');
  await db.query('SET LOCAL search_path = pg_catalog');
  await db.query("SET LOCAL lock_timeout = '5s'");
  await db.query("SET LOCAL idle_in_transaction_session_timeout = '60s'");
  const table = qualifyTable(req.table, 'postgresql', req.database, req.schema);
  await db.query('LOCK TABLE ONLY ' + table + (req.write ? ' IN ACCESS EXCLUSIVE MODE' : ' IN ACCESS SHARE MODE'));
  const { oid } = await relation(db, req);
  await withSchemaWork('postgresql', req, work, signal, {
    inspect: () => inspectTable(db, req, oid, scope),
    async execute(text, step) {
      const result = await db.query(text);
      if (result.command !== (step.kind === 'column' ? 'ALTER' : 'CREATE') || (await relation(db, req)).oid !== oid) {
        throw Error('结构部署未修改预期的表。');
      }
    },
  });
}
