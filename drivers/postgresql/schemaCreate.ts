import type { Client } from 'pg';
import { qualifyTable } from '../../sdk/driver';
import { createStatement, type CreateDefinition, type CreateRequest, type CreateResult } from '../schemaCreate';
import { schemaDigest } from '../schemaSession';
import { lockedSchemaWork } from './schemaSession';

// The existing inspector supplies identity, revision, column order and ordered index keys.
// Reject semantics which cannot be represented by CreateDefinition, including options that
// TableStructure intentionally omits. All checks use the same locked, schema-qualified table.
const ordinary = `
  SELECT t.oid FROM pg_catalog.pg_class t JOIN pg_am am ON am.oid=t.relam
  WHERE t.oid=$1::regclass AND am.amname='heap' AND t.reloptions IS NULL
    AND t.reltablespace=0 AND t.relacl IS NULL AND t.relreplident='d' AND NOT t.relforcerowsecurity
    AND obj_description(t.oid,'pg_class') IS NULL
    AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=t.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_statistic_ext WHERE stxrelid=t.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_seclabel WHERE classoid='pg_class'::regclass AND objoid=t.oid)
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid
      WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped AND (
        ty.typnamespace<>'pg_catalog'::regnamespace OR ty.typtype<>'b' OR a.attndims<>0
        OR a.attcollation<>ty.typcollation OR a.attstorage<>ty.typstorage OR a.atthasdef OR a.atthasmissing
        OR a.attgenerated<>'' OR a.attidentity<>'' OR NOT a.attislocal OR a.attinhcount<>0
        OR a.attacl IS NOT NULL OR a.attstattarget>=0 OR coalesce(to_jsonb(a)->>'attcompression','')<>''
        OR EXISTS (SELECT 1 FROM unnest(a.attoptions) v WHERE v !~ '^pg_attver=[0-9]+$')
        OR col_description(t.oid,a.attnum) IS NOT NULL))
    AND NOT EXISTS (
      SELECT 1 FROM pg_constraint c WHERE c.confrelid=t.oid OR (c.conrelid=t.oid AND (
        c.contype<>'p' OR c.conname<>t.relname||'_pkey' OR c.condeferrable OR c.condeferred
        OR NOT c.convalidated OR obj_description(c.oid,'pg_constraint') IS NOT NULL)))
    AND NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am ia ON ia.oid=idx.relam
      WHERE i.indrelid=t.oid AND (NOT i.indisprimary OR NOT i.indisunique OR NOT i.indimmediate
        OR NOT i.indisready OR NOT i.indisvalid OR NOT i.indislive OR i.indisclustered OR i.indisreplident
        OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnatts<>i.indnkeyatts OR ia.amname<>'btree'
        OR idx.reloptions IS NOT NULL OR idx.reltablespace<>0 OR obj_description(idx.oid,'pg_class') IS NOT NULL
        OR NOT EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conrelid=t.oid AND c.contype='p' AND c.conindid=idx.oid)
        OR EXISTS (
          SELECT 1 FROM unnest(i.indkey) WITH ORDINALITY k(num,pos)
          LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
          LEFT JOIN pg_opclass op ON op.oid=i.indclass[k.pos::integer-1]
          WHERE k.num<=0 OR i.indoption[k.pos::integer-1]<>0 OR i.indcollation[k.pos::integer-1]<>a.attcollation
            OR op.opcdefault IS NOT TRUE OR op.opcnamespace<>'pg_catalog'::regnamespace)))`;

async function readTable(db: Client, req: CreateRequest, signal: AbortSignal) {
  const { database, schema, table } = req;
  const target = qualifyTable(table, 'postgresql', database, schema);
  let result!: Extract<CreateResult, {kind:'source'}>;
  await lockedSchemaWork(db, { database, schema, table, write: req.action === 'create' }, async session => {
    const { identity, revision, structure } = await session.inspect();
    const { columns, indexes, foreignKeys } = structure;
    if (indexes.length > 1 || indexes.some(i => !i.primary || !i.unique || i.name !== table + '_pkey') ||
        foreignKeys.length || (await db.query(ordinary, [target])).rows.length !== 1) throw Error();
    const primaryKey = indexes[0]?.columns ?? [];
    if (columns.some(c => c.primaryKey !== primaryKey.includes(c.name) || c.defaultValue !== null ||
        c.autoIncrement || c.comment !== undefined)) throw Error();
    const definition: CreateDefinition = {
      columns: columns.map(({name,type,nullable}) => ({name,type,nullable})), primaryKey,
    };
    createStatement('postgresql', req, definition);
    result = { kind: 'source', identity, revision, definition };
  }, signal);
  return result;
}

// Prove the database and schema, not a global catalog revision. Creating a sibling table
// must leave this proof valid. A missing name cannot be locked: CREATE itself is the arbiter.
async function namespace(db: Client, req: CreateRequest, sql: string, occupied: boolean) {
  const keyName=req.action!=='source' && req.definition.primaryKey.length?req.table+'_pkey':null;
  if (keyName && Buffer.byteLength(keyName)>63) throw Error();
  const { rows } = await db.query(`
    SELECT d.oid AS dbid, n.oid AS namespace, n.nspowner, n.nspacl, current_user AS role,
           extract(epoch FROM pg_postmaster_start_time())::text AS started, inet_server_port() AS port,
           (EXISTS (SELECT 1 FROM pg_class WHERE relnamespace=n.oid AND (relname=$3 OR relname=$4))
            OR EXISTS (SELECT 1 FROM pg_type WHERE typnamespace=n.oid AND typname=$3)) AS occupied
    FROM pg_catalog.pg_database d JOIN pg_namespace n ON n.nspname=$2
    WHERE d.datname=current_database() AND d.datname=$1 AND has_schema_privilege(n.oid,'USAGE')
      AND has_schema_privilege(n.oid,'CREATE') AND NOT pg_is_other_temp_schema(n.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D'
                      AND (evttags IS NULL OR 'CREATE TABLE'=ANY(evttags)))`,
  [req.database, req.schema, req.table, keyName]);
  if (rows.length !== 1 || rows[0].occupied !== occupied) throw Error();
  const { dbid, namespace, nspowner, nspacl, role, started, port } = rows[0];
  if (!dbid || !namespace || !started || !port) throw Error();
  return schemaDigest('postgresql-create', started, port, dbid, namespace, nspowner, nspacl, role,
    req.database, req.schema, req.table, sql);
}

export async function postgresCreate(db: Client, req: CreateRequest, signal: AbortSignal): Promise<CreateResult> {
  if (req.action === 'source') return readTable(db, req, signal);
  const sql = createStatement('postgresql', req, req.definition);
  await db.query('SET LOCAL search_path = pg_catalog');
  await db.query("SET LOCAL lock_timeout = '5s'");
  const proof = await namespace(db, req, sql, false);
  signal.throwIfAborted();
  if (req.action === 'probe') return { kind: 'missing', identity: proof, sql };
  if (req.expected !== proof || req.sql !== sql) throw Error();
  const query = { text: sql, queryMode: 'extended' };
  if ((await db.query(query)).command !== 'CREATE') throw Error();
  const { identity, definition } = await readTable(db, req, signal);
  const target = qualifyTable(req.table, 'postgresql', req.database, req.schema);
  if (createStatement('postgresql', req, definition) !== sql ||
      (await db.query('SELECT 1 FROM ONLY ' + target + ' LIMIT 1')).rows.length ||
      await namespace(db, req, sql, true) !== proof) throw Error();
  signal.throwIfAborted();
  return { kind: 'created', identity, definition, rows: 0 };
}
