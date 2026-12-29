import { isDeepStrictEqual } from 'node:util';
import type { Client } from 'pg';
import { qualifyTable, type ForeignKeyMeta } from '../../sdk/driver';
import { createStatements, type CreateAction, type CreateDefault, type CreateDefinition, type CreateParent,
  type CreateForeignKey, type CreateRequest, type CreateResult } from '../schemaCreate';
import { schemaDigest } from '../schemaSession';
import type { CycleRequest, CycleResult } from '../schemaCycle';
import { lockedSchemaWork } from './schemaSession';

// The existing inspector supplies identity, revision, column order and ordered index keys.
// Reject semantics which cannot be represented by CreateDefinition, including options that
// TableStructure intentionally omits. All checks use the same locked, schema-qualified table.
const ordinary = `
  SELECT t.oid, has_table_privilege(t.oid,'REFERENCES') AS can_reference,
    (SELECT count(*)::integer FROM pg_constraint WHERE conrelid=t.oid AND contype='f') AS foreign_count,
    ARRAY(SELECT conname::text FROM pg_constraint WHERE conrelid=t.oid AND contype='u') AS unique_constraints
  FROM pg_catalog.pg_class t JOIN pg_am am ON am.oid=t.relam
  WHERE t.oid=$1::regclass AND am.amname='heap' AND t.reloptions IS NULL
    AND current_setting('server_encoding')<>'SQL_ASCII'
    AND t.reltablespace=0 AND t.relacl IS NULL AND t.relreplident='d' AND NOT t.relforcerowsecurity
    AND obj_description(t.oid,'pg_class') IS NULL
    AND NOT EXISTS (SELECT 1 FROM pg_policy WHERE polrelid=t.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_statistic_ext WHERE stxrelid=t.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_seclabel WHERE classoid='pg_class'::regclass AND objoid=t.oid)
    AND NOT EXISTS (SELECT 1 FROM pg_depend WHERE classid='pg_class'::regclass AND objid=t.oid
                    AND refclassid='pg_extension'::regclass AND deptype IN ('e','x'))
    AND NOT EXISTS (
      SELECT 1 FROM pg_attribute a JOIN pg_type ty ON ty.oid=a.atttypid
      WHERE a.attrelid=t.oid AND a.attnum>0 AND NOT a.attisdropped AND (
        ty.typnamespace<>'pg_catalog'::regnamespace OR ty.typtype<>'b' OR a.attndims<>0
        OR a.attcollation<>ty.typcollation OR a.attstorage<>ty.typstorage OR a.atthasmissing
        OR a.atthasdef<>EXISTS (SELECT 1 FROM pg_attrdef df WHERE df.adrelid=t.oid AND df.adnum=a.attnum)
        OR EXISTS (SELECT 1 FROM pg_attrdef df JOIN pg_depend dep
                   ON dep.classid='pg_attrdef'::regclass AND dep.objid=df.oid
                   WHERE df.adrelid=t.oid AND df.adnum=a.attnum AND dep.deptype<>'a')
        OR a.attgenerated<>'' OR a.attidentity<>'' OR NOT a.attislocal OR a.attinhcount<>0
        OR a.attacl IS NOT NULL OR a.attstattarget>=0 OR coalesce(to_jsonb(a)->>'attcompression','')<>''
        OR EXISTS (SELECT 1 FROM unnest(a.attoptions) v WHERE v !~ '^pg_attver=[0-9]+$')
        OR col_description(t.oid,a.attnum) IS NOT NULL))
    AND NOT EXISTS (
      SELECT 1 FROM pg_constraint c WHERE c.conrelid=t.oid AND (
        c.contype NOT IN ('p','u','f') OR (c.contype='p' AND c.conname<>t.relname||'_pkey')
        OR c.condeferrable OR c.condeferred OR NOT c.convalidated OR NOT c.conislocal OR c.coninhcount<>0
        OR c.conparentid<>0 OR obj_description(c.oid,'pg_constraint') IS NOT NULL
        OR (c.contype<>'f' AND NOT EXISTS (SELECT 1 FROM pg_index own JOIN pg_class backing ON backing.oid=own.indexrelid
                       WHERE own.indrelid=t.oid AND own.indexrelid=c.conindid AND backing.relname=c.conname
                         AND own.indisunique AND own.indisprimary=(c.contype='p')
                         AND c.conkey=ARRAY(SELECT unnest(own.indkey))))))
    AND NOT EXISTS (
      SELECT 1 FROM pg_index i JOIN pg_class idx ON idx.oid=i.indexrelid JOIN pg_am ia ON ia.oid=idx.relam
      WHERE i.indrelid=t.oid AND ((i.indisprimary AND NOT i.indisunique) OR NOT i.indimmediate OR i.indisexclusion
        OR coalesce((to_jsonb(i)->>'indnullsnotdistinct')::boolean,false)
        OR NOT i.indisready OR NOT i.indisvalid OR NOT i.indislive OR i.indisclustered OR i.indisreplident
        OR i.indexprs IS NOT NULL OR i.indpred IS NOT NULL OR i.indnatts<>i.indnkeyatts OR ia.amname<>'btree'
        OR idx.relkind<>'i' OR idx.relpersistence<>'p' OR idx.relnamespace<>t.relnamespace OR idx.relowner<>t.relowner
        OR idx.reloptions IS NOT NULL OR idx.reltablespace<>0 OR idx.relacl IS NOT NULL
        OR obj_description(idx.oid,'pg_class') IS NOT NULL
        OR EXISTS (SELECT 1 FROM pg_seclabel WHERE classoid='pg_class'::regclass AND objoid=idx.oid)
        OR EXISTS (SELECT 1 FROM pg_depend WHERE classid='pg_class'::regclass AND objid=idx.oid
                   AND refclassid='pg_extension'::regclass AND deptype IN ('e','x'))
        OR EXISTS (SELECT 1 FROM pg_attribute x WHERE x.attrelid=idx.oid AND x.attnum>0
                   AND (x.attoptions IS NOT NULL OR x.attstattarget>=0 OR x.attacl IS NOT NULL
                        OR col_description(idx.oid,x.attnum) IS NOT NULL))
        OR (i.indisprimary AND NOT EXISTS (
              SELECT 1 FROM pg_constraint c WHERE c.conrelid=t.oid AND c.contype='p' AND c.conindid=idx.oid))
        OR EXISTS (SELECT 1 FROM pg_constraint c WHERE c.conindid=idx.oid AND c.conrelid<>t.oid AND c.contype<>'f')
        OR EXISTS (
          SELECT 1 FROM unnest(i.indkey) WITH ORDINALITY k(num,pos)
          LEFT JOIN pg_attribute a ON a.attrelid=i.indrelid AND a.attnum=k.num
          LEFT JOIN pg_opclass op ON op.oid=i.indclass[k.pos::integer-1]
          WHERE k.num<=0 OR i.indoption[k.pos::integer-1]<>0 OR i.indcollation[k.pos::integer-1]<>a.attcollation
            OR pg_get_indexdef(idx.oid,k.pos::integer,false)<>quote_ident(a.attname)
            OR op.opcdefault IS NOT TRUE OR op.opcnamespace<>'pg_catalog'::regnamespace)))`;

// Only outgoing constraints belong to this table. An incoming FK is recreated
// with its child. The referenced index must prove the exact ordered parent key.
const foreignEvidence = `
  SELECT fk.conname, fk.confdeltype, fk.confupdtype, parent.relname, cardinality(fk.conkey) AS width,
    (current_setting('session_replication_role')='origin' AND fk.confmatchtype='s'
     AND coalesce((to_jsonb(fk)->>'conenforced')::boolean,true)
     AND NOT coalesce((to_jsonb(fk)->>'conperiod')::boolean,false)
     AND to_jsonb(fk)->>'confdelsetcols' IS NULL
     AND parent.relnamespace=child.relnamespace AND parent.relkind='r'
     AND parent.relpersistence='p' AND NOT parent.relispartition
     AND idx.indrelid=parent.oid AND idx.indisunique AND idx.indisvalid AND idx.indimmediate
     AND idx.indnatts=idx.indnkeyatts AND am.amname='btree'
     AND idx.indisready AND idx.indislive AND idx.indexprs IS NULL AND idx.indpred IS NULL
     AND NOT coalesce((to_jsonb(idx)->>'indnullsnotdistinct')::boolean,false)
     AND cardinality(fk.conkey)=cardinality(fk.confkey) AND fk.confkey=ARRAY(SELECT unnest(idx.indkey))
     AND NOT EXISTS (
       SELECT 1 FROM generate_subscripts(fk.conkey,1) k(pos)
       LEFT JOIN pg_attribute a ON a.attrelid=child.oid AND a.attnum=fk.conkey[k.pos]
       LEFT JOIN pg_attribute b ON b.attrelid=parent.oid AND b.attnum=fk.confkey[k.pos]
       LEFT JOIN pg_opclass op ON op.oid=idx.indclass[k.pos-1]
       WHERE a.attnum IS NULL OR b.attnum IS NULL OR a.attisdropped OR b.attisdropped
         OR op.opcdefault IS NOT TRUE OR op.opcnamespace<>'pg_catalog'::regnamespace
         OR idx.indoption[k.pos-1]<>0 OR idx.indcollation[k.pos-1]<>b.attcollation
         OR a.atttypid<>b.atttypid OR a.atttypmod<>b.atttypmod OR a.attcollation<>b.attcollation
         OR b.attgenerated<>'' OR b.attidentity<>'')
     AND (SELECT count(*)=4 AND count(DISTINCT tr.tgfoid)=4 AND bool_and(
            tr.tgenabled='O' AND tr.tgisinternal AND NOT tr.tgdeferrable AND NOT tr.tginitdeferred
            AND tr.tgconstrindid=fk.conindid AND fn.pronamespace='pg_catalog'::regnamespace
            AND ((tr.tgrelid=child.oid AND tr.tgconstrrelid=parent.oid
                  AND fn.proname IN ('RI_FKey_check_ins','RI_FKey_check_upd'))
              OR (tr.tgrelid=parent.oid AND tr.tgconstrrelid=child.oid
                  AND fn.proname ~ '^RI_FKey_(noaction|restrict|cascade|setnull|setdefault)_(del|upd)$')))
          FROM pg_trigger tr JOIN pg_proc fn ON fn.oid=tr.tgfoid WHERE tr.tgconstraint=fk.oid)) AS supported
  FROM pg_catalog.pg_constraint fk
  JOIN pg_class child ON child.oid=fk.conrelid JOIN pg_class parent ON parent.oid=fk.confrelid
  JOIN pg_index idx ON idx.indexrelid=fk.conindid
  JOIN pg_class backing ON backing.oid=idx.indexrelid JOIN pg_am am ON am.oid=backing.relam
  WHERE fk.conrelid=$1::regclass AND fk.contype='f'`;

const actions = new Map<string, CreateAction>([
  ['a','NO ACTION'], ['r','RESTRICT'], ['c','CASCADE'], ['n','SET NULL'], ['d','SET DEFAULT'],
]);
async function references(db: Client, target: string, parts: ForeignKeyMeta[], count: number): Promise<CreateForeignKey[]> {
  if (!Number.isInteger(count) || count !== new Set(parts.map(p => p.name)).size || count > 32) throw Error();
  if (!count) return [];
  const { rows } = await db.query(foreignEvidence, [target]);
  if (rows.length !== count) throw Error();
  const keys = new Map<string, CreateForeignKey>();
  for (const row of rows) {
    const onDelete = actions.get(row.confdeltype), onUpdate = actions.get(row.confupdtype);
    // schema-session emits each pair in conkey/confkey subscript order.
    const pairs = parts.filter(p => p.name === row.conname);
    if (row.supported !== true || !onDelete || !onUpdate || keys.has(row.conname) ||
        pairs.length !== row.width || pairs.some(p => p.referencedTable !== row.relname)) throw Error();
    keys.set(row.conname, { name: row.conname, table: row.relname, onDelete, onUpdate,
      columns: pairs.map(p => p.column), references: pairs.map(p => p.referencedColumn) });
  }
  if (parts.some(p => !keys.has(p.name))) throw Error();
  return [...keys.keys()].sort().map(name => keys.get(name)!);
}

// pg_get_expr omits implicit assignment casts, but decorates negative and wide
// constants with their scalar type. Never evaluate the expression or reuse it as SQL.
function catalogDefault(type: string, expression: string | null): CreateDefault | null {
  if (expression === null) return null;
  // pg_get_expr runs with search_path=pg_catalog. The ordinary-table check
  // rejects user function dependencies, even if a function has a familiar name.
  const clock=/^(CURRENT_TIMESTAMP|CURRENT_DATE|CURRENT_TIME|LOCALTIMESTAMP|LOCALTIME)(?:\(([0-6])\))?$/.exec(expression);
  if(clock) return {kind:'clock',value:clock[1] as Extract<CreateDefault,{kind:'clock'}>['value'],
    precision:clock[2]===undefined?null:Number(clock[2])};
  if(expression==='now()'||expression==='transaction_timestamp()')
    return {kind:'clock',value:expression==='now()'?'now':'transaction_timestamp',precision:null};
  if (type === 'boolean' && (expression === 'true' || expression === 'false')) {
    return { kind: 'boolean', value: expression };
  }
  const text = /^'((?:[^']|'')*)'::(text|character varying)$/.exec(expression);
  if (text && text[2] === type.split('(')[0]) return { kind: 'text', value: text[1].replaceAll("''", "'") };
  if (/^(?:smallint|integer|bigint|numeric(?:\(\d+,\d+\))?)$/.test(type)) {
    const quoted = /^'(-?\d+(?:\.\d+)?)'::(smallint|integer|bigint|numeric)$/.exec(expression);
    if (quoted && (quoted[2] === 'numeric' || !quoted[1].includes('.'))) return { kind: 'number', value: quoted[1] };
    if (/^-?\d+(?:\.\d+)?$/.test(expression)) return { kind: 'number', value: expression };
  }
  throw Error();
}

async function readTable(db: Client, req: Pick<CreateRequest,'action'|'database'|'schema'|'table'>,
    signal: AbortSignal, parent?: CreateParent['kind']) {
  const { database, schema, table } = req;
  const target = qualifyTable(table, 'postgresql', database, schema);
  let result!: Extract<CreateResult, {kind:'source'}>;
  await lockedSchemaWork(db, { database, schema, table, write: req.action === 'create' }, async session => {
    const { identity, revision, structure, addableIndexes } = await session.inspect();
    const { columns, indexes, foreignKeys } = structure;
    const primary = indexes.filter(i => i.primary);
    const secondary = indexes.filter(i => !i.primary);
    if (primary.length > 1 || primary.some(i => !i.unique || i.name !== table + '_pkey') ||
        secondary.some(i => !i.unique && !addableIndexes.includes(i.name))) throw Error();
    const { rows } = await db.query(ordinary, [target]);
    if (rows.length !== 1 || !Array.isArray(rows[0].unique_constraints) ||
        (parent && rows[0].can_reference !== true)) throw Error();
    // Only newly created parents must still be empty. Never read business rows
    // from existing parents, even when checking them under the write lock.
    if (parent === 'created' && (await db.query('SELECT 1 FROM ONLY ' + target + ' LIMIT 1')).rows.length) throw Error();
    // A UNIQUE constraint owns an index of the same name. The catalog query
    // verifies ownership and key order, so do not emit the backing index twice.
    const constraints = new Set<string>(rows[0].unique_constraints);
    if (constraints.size !== rows[0].unique_constraints.length ||
        [...constraints].some(name => !secondary.some(i => i.unique && i.name === name))) throw Error();
    const primaryKey = primary[0]?.columns ?? [];
    if (columns.some(c => c.primaryKey !== primaryKey.includes(c.name) ||
        c.autoIncrement || c.comment !== undefined)) throw Error();
    const definition: CreateDefinition = {
      columns: columns.map(({name,type,nullable,defaultValue}) => ({
        name, type, nullable, defaultValue: catalogDefault(type, defaultValue),
      })), primaryKey,
      foreignKeys: await references(db, target, foreignKeys, rows[0].foreign_count),
      uniqueConstraints: secondary.filter(i => constraints.has(i.name)).map(({ name, columns }) => ({ name, columns }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
      // Catalog order reflects OIDs. Sort names only, never the keys inside each index.
      indexes: secondary.filter(i => !constraints.has(i.name)).map(({ name, columns, unique }) => ({ name, columns, unique }))
        .sort((a, b) => a.name < b.name ? -1 : a.name > b.name ? 1 : 0),
    };
    createStatements('postgresql', req, definition);
    result = { kind: 'source', identity, revision, definition };
  }, signal, parent === 'existing' ? 'reference' : 'all');
  return result;
}

// Prove the database and schema, not a global catalog revision. Creating a sibling table
// must leave this proof valid. A missing name cannot be locked: CREATE itself is the arbiter.
async function namespace(db: Client, req: Exclude<CreateRequest, { action: 'source' | 'reference' }>,
    statements: ReturnType<typeof createStatements>, occupied: boolean, alters = false) {
  const names = [req.table, ...req.definition.indexes.map(i => i.name), ...req.definition.uniqueConstraints.map(i => {
    if (i.name === null) throw Error();
    return i.name;
  })];
  if (req.definition.primaryKey.length) names.push(req.table + '_pkey');
  if (new Set(names).size !== names.length || names.some(name => Buffer.byteLength(name) > 63)) throw Error();
  const { rows } = await db.query(`
    SELECT d.oid AS dbid, n.oid AS namespace, n.nspowner, n.nspacl, current_user AS role,
           extract(epoch FROM pg_postmaster_start_time())::text AS started, inet_server_port() AS port,
           (SELECT count(*)::integer FROM pg_class WHERE relnamespace=n.oid AND relname=ANY($4::name[])) AS relations,
           EXISTS (SELECT 1 FROM pg_type WHERE typnamespace=n.oid AND typname=$3) AS occupied
    FROM pg_catalog.pg_database d JOIN pg_namespace n ON n.nspname=$2
    WHERE d.datname=current_database() AND d.datname=$1 AND has_schema_privilege(n.oid,'USAGE')
      AND current_setting('server_encoding')<>'SQL_ASCII'
      AND (NOT $6::boolean OR current_setting('session_replication_role')='origin')
      AND has_schema_privilege(n.oid,'CREATE') AND NOT pg_is_other_temp_schema(n.oid)
      AND NOT EXISTS (SELECT 1 FROM pg_event_trigger WHERE evtenabled<>'D'
                      AND (evttags IS NULL OR 'CREATE TABLE'=ANY(evttags)
                           OR ($5::boolean AND 'CREATE INDEX'=ANY(evttags))
                           OR ($7::boolean AND 'ALTER TABLE'=ANY(evttags))))`,
  [req.database, req.schema, req.table, names, names.length > 1, req.definition.foreignKeys.length > 0, alters]);
  if (rows.length !== 1 || rows[0].occupied !== occupied ||
      rows[0].relations !== (occupied ? names.length : 0)) throw Error();
  const { dbid, namespace, nspowner, nspacl, role, started, port } = rows[0];
  if (!dbid || !namespace || !started || !port) throw Error();
  return schemaDigest('postgresql-create', started, port, dbid, namespace, nspowner, nspacl, role,
    req.database, req.schema, req.table, statements.sql, statements.indexSql);
}

function sameStatements(a: ReturnType<typeof createStatements>, b: ReturnType<typeof createStatements>) {
  return a.sql === b.sql && a.indexSql.length === b.indexSql.length && a.indexSql.every((sql, i) => sql === b.indexSql[i]);
}

async function prepare(db:Client) {
  // Both the deparser and the generated literals must treat backslashes as data.
  await db.query('SET LOCAL standard_conforming_strings = on');
  // node-postgres sends UTF-8 bytes. A different wire encoding can read back
  // those same bytes but leave a different string stored in the database.
  await db.query("SET LOCAL client_encoding = 'UTF8'");
}

async function verifyParents(db:Client, req:{database:string;schema?:string;parents:CreateParent[]}, signal:AbortSignal) {
  for (const parent of req.parents) {
    signal.throwIfAborted();
    const actual = await readTable(db, {action:'create', database:req.database,schema:req.schema,table:parent.table},
      signal,parent.kind);
    if (actual.identity !== parent.identity || (parent.kind === 'existing' && actual.revision !== parent.revision) ||
        !isDeepStrictEqual(actual.definition,parent.definition)) throw Error();
  }
}

export async function postgresCreate(db: Client, req: CreateRequest, signal: AbortSignal): Promise<CreateResult> {
  await prepare(db);
  if (req.action === 'source') return readTable(db, req, signal);
  if (req.action === 'reference') {
    const parent = await readTable(db, req, signal, 'existing');
    return { ...parent, kind: 'reference' };
  }
  const statements = createStatements('postgresql', req, req.definition);
  await db.query('SET LOCAL search_path = pg_catalog');
  await db.query("SET LOCAL lock_timeout = '5s'");
  const proof = await namespace(db, req, statements, false);
  signal.throwIfAborted();
  if (req.action === 'probe') return { kind: 'missing', identity: proof, ...statements };
  if (req.expected !== proof || !sameStatements(statements, req)) throw Error();
  // External parents can be missing at probe time. createRequest checks the
  // exact list and key mappings. Lock and compare every parent in this very
  // transaction before the first CREATE, retaining each lock until commit.
  await verifyParents(db,req,signal);
  // The adapter holds one transaction through the entire sequence and the final inspection.
  for (const text of [statements.sql, ...statements.indexSql]) {
    signal.throwIfAborted();
    const query = { text, queryMode: 'extended' };
    if ((await db.query(query)).command !== 'CREATE') throw Error();
  }
  signal.throwIfAborted();
  const { identity, definition } = await readTable(db, req, signal);
  const target = qualifyTable(req.table, 'postgresql', req.database, req.schema);
  if (!sameStatements(statements, createStatements('postgresql', req, definition)) ||
      (await db.query('SELECT 1 FROM ONLY ' + target + ' LIMIT 1')).rows.length ||
      await namespace(db, req, statements, true) !== proof) throw Error();
  signal.throwIfAborted();
  return { kind: 'created', identity, definition, rows: 0 };
}

// cycleRequest verifies the split CREATE and ALTER statements. The missing-name
// proof is still bound to the full final definition, including every cyclic key.
export async function postgresCycle(db:Client, req:CycleRequest, signal:AbortSignal,
    progress:(completed:number)=>void):Promise<CycleResult> {
  await prepare(db);
  await db.query('SET LOCAL search_path = pg_catalog');
  await db.query("SET LOCAL lock_timeout = '5s'");
  const {database,schema,members}=req;
  const catalog=members.map(({table,definition})=>{
    const target={action:'probe' as const,database,schema,table,definition};
    return {target,statements:createStatements('postgresql',target,definition)};
  });
  for (const [i,{target,statements}] of catalog.entries()) {
    signal.throwIfAborted();
    if (await namespace(db,target,statements,false,true)!==members[i].expected) throw Error();
  }
  if (req.action==='probe') return {kind:'ready'};
  await verifyParents(db,req,signal);
  const execute=async(text:string,command:'CREATE'|'ALTER')=>{
    signal.throwIfAborted();
    const query={text,queryMode:'extended'};
    if ((await db.query(query)).command!==command) throw Error();
  };
  // Even independent UNIQUE indexes may supply the referenced key. Finish all
  // tables and indexes before PostgreSQL resolves the deferred statements.
  let complete=0;
  progress(complete);
  for (const {sql,indexSql} of members) {
    await execute(sql,'CREATE');
    for (const index of indexSql) await execute(index,'CREATE');
    progress(++complete);
  }
  for (const {alterSql} of members) {
    if (alterSql===null) throw Error();
    await execute(alterSql,'ALTER');
    progress(++complete);
  }
  await verifyParents(db,req,signal);
  const tables:Extract<CycleResult,{kind:'created'}>['tables']=[];
  for (const [i,{target,statements}] of catalog.entries()) {
    signal.throwIfAborted();
    const {table}=target;
    const {identity,definition}=await readTable(db,{action:'create',database,schema,table},signal,'created');
    if (!isDeepStrictEqual(definition,target.definition) ||
        await namespace(db,target,statements,true,true)!==members[i].expected) throw Error();
    tables.push({table,identity,definition,rows:0});
  }
  signal.throwIfAborted();
  return {kind:'created',tables};
}
