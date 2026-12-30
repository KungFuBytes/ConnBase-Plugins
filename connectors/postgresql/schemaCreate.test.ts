import { createRequire } from 'node:module';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { PostgresAdapter } from '../../drivers/postgresql/adapter';
import type { CreateDefinition, CreateRequest, SqlSchemaCreate } from '../../drivers/schemaCreate';
import { cycleStatements, type CycleMember, type SqlSchemaCycle } from '../../drivers/schemaCycle';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { ConnectionConfig } from '../../sdk/driver';

const pg = createRequire(new URL('../../drivers/postgresql/adapter.ts', import.meta.url))('pg');
const scope = { database: 'sandbox', schema: 'audit', table: 'items' };
const definition: CreateDefinition = {
  columns: [
    { name: 'tenant', type: 'integer', nullable: false, defaultValue: null },
    { name: 'sku', type: 'text', nullable: false, defaultValue: null },
    { name: 'amount', type: 'numeric(12,2)', nullable: true, defaultValue: null },
  ],
  primaryKey: ['sku','tenant'], indexes: [], uniqueConstraints: [], foreignKeys: [],
};
const child: CreateDefinition = { ...definition, foreignKeys: [
  { name: 'FK_catalog', columns: ['sku','tenant'], table: 'catalog', references: ['sku','tenant'],
    onDelete: 'CASCADE', onUpdate: 'RESTRICT' },
] };
const indexed: CreateDefinition = { ...definition, indexes: [
  { name: 'BySku', columns: ['sku','amount'], unique: false },
  { name: 'by_amount', columns: ['amount','tenant'], unique: false },
] };
const indexSql = [
  'CREATE INDEX "BySku" ON "audit"."items" ("sku", "amount")',
  'CREATE INDEX "by_amount" ON "audit"."items" ("amount", "tenant")',
];
const uniqueDefinition: CreateDefinition = {
  ...definition,
  uniqueConstraints: [{ name: 'SkuOnce', columns: ['sku'] }, { name: 'per_tenant', columns: ['tenant','amount'] }],
  indexes: [
    { name: 'BySku', columns: ['sku','amount'], unique: true },
    indexed.indexes[1],
  ],
};
const uniqueSql = 'CREATE UNIQUE INDEX "BySku" ON "audit"."items" ("sku", "amount")';

function fixture(readOnly = false) {
  const db = new PostgresAdapter({ type: 'postgresql', database: scope.database, readOnly } as ConnectionConfig, '127.0.0.1', 0);
  const controller = new AbortController();
  const state = { occupied: false, namespace: 20, noKey: false, special: false, extraIndex: false,
    cyclic:new Map<string,CreateDefinition['foreignKeys']>(), alterTrigger:false, failAlter:'', driftAfterAlter:false,
    failRollback:false,
    columns: definition.columns, defaults: new Map<string,string>(),
    foreignKeys: [] as CreateDefinition['foreignKeys'], canReference: true, invalidForeign: false,
    specialParentKey: false, missingParts: false,
    parentOid: 31, changedParent: false, populatedParent: false, incoming: false, parentVersion: 1,
    ordinary: [] as CreateDefinition['indexes'], backed: [] as string[],
    taken: '', indexTrigger: false, indexError: '', reverseColumns: false, notedIndex: false, unique: false,
    cancelAfterIndex: false, extensionIndex: false, nullsNotDistinct: false, deferrable: false,
    failCommit: false, changeAfterCreate: false, nonempty: false, wrongType: false, nativeError: false };
  const seen: string[] = [];
  let table = scope.table;
  const connected = vi.spyOn(pg.Client.prototype, 'connect').mockResolvedValue(undefined);
  const closed = vi.spyOn(pg.Client.prototype, 'end').mockResolvedValue(undefined);
  vi.spyOn(pg.Client.prototype, 'query').mockImplementation(async (...args: unknown[]) => {
    const text: string = typeof args[0] === 'string' ? args[0] : (args[0] as {text:string}).text;
    seen.push(text);
    if (text.startsWith('LOCK TABLE ONLY')) table = text.split('"')[3];
    const parent = table !== scope.table;
    const oid = table === 'catalog' ? state.parentOid : table === 'inventory' ? 32 : 30;
    const foreign = state.cyclic.get(table) ?? (parent ? [] : state.foreignKeys);
    if (text.includes('FROM pg_catalog.pg_database d')) {
      const [, , , names, createsIndexes, , alters] = args[1] as [string, string, string, string[], boolean,boolean,boolean];
      if (state.indexTrigger && createsIndexes && text.includes("'CREATE INDEX'=ANY(evttags)")) return { rows: [] };
      if (state.alterTrigger && alters && text.includes("'ALTER TABLE'=ANY(evttags)")) return {rows:[]};
      const relations = state.occupied ? names.length : names.includes(state.taken) ? 1 : 0;
      return { rows: [{ dbid: 2, namespace: state.namespace, started: '123.45', port: 5432,
        occupied: state.occupied, relations }] };
    }
    if (text.startsWith('CREATE TABLE')) {
      if (state.nativeError) throw Error('private SQL and user');
      if (state.changeAfterCreate) state.namespace++;
      state.occupied = true;
      return { command: 'CREATE' };
    }
    if (text.startsWith('ALTER TABLE')) {
      if (text.split('"')[3]===state.failAlter) throw Error('private SQL and role');
      if (state.driftAfterAlter) state.parentVersion++;
      return {command:'ALTER'};
    }
    if (text.startsWith('CREATE INDEX') || text.startsWith('CREATE UNIQUE INDEX')) {
      const index = text === uniqueSql ? uniqueDefinition.indexes[0] : indexed.indexes[indexSql.indexOf(text)];
      if (!index || index.name === state.indexError) throw Error('private index SQL and role');
      state.ordinary.unshift(index);
      if (state.cancelAfterIndex) controller.abort();
      return { command: 'CREATE' };
    }
    if (text.includes('FROM pg_catalog.pg_class t')) {
      const dependency = state.extensionIndex &&
        /FROM pg_depend [^)]*objid=idx\.oid[^)]*pg_extension[^)]*deptype IN \('e','x'\)/.test(text);
      const unsupported = state.special || dependency ||
        (state.deferrable && text.includes('c.condeferrable')) ||
        (state.nullsNotDistinct && text.includes("to_jsonb(i)->>'indnullsnotdistinct'"));
      return { rows: unsupported ? [] : [{ oid, unique_constraints: state.backed, can_reference: state.canReference,
        foreign_count: foreign.length }] };
    }
    if (text.includes('FROM pg_class t')) return { rows: [{ dbid: 2, namespace: state.namespace, oid }] };
    if (text.includes('FROM pg_attribute a JOIN pg_type')) return { rows: state.columns.map(c => ({
      attname: c.name, type: state.wrongType && c.name === 'amount' ? 'text' : c.type,
      pk: !state.noKey && definition.primaryKey.includes(c.name),
      def: parent && state.changedParent && c.name === 'amount' ? '1.00' : state.defaults.get(c.name) ?? null,
      attnotnull: !c.nullable, comment: null, attoptions: parent ? ['pg_attver=' + state.parentVersion] : null,
    })) };
    if (text.includes('FROM pg_index i JOIN')) return { rows: [
      ...(state.cyclic.size && parent ? [] : state.ordinary).map(({name, columns, unique}) => ({
        relname: name, indisprimary: false, indisunique: unique || state.unique,
        names: state.reverseColumns ? [...columns].reverse() : columns,
        plain: !unique && !state.unique, comment: state.notedIndex ? 'metadata' : null,
      })),
      ...(state.noKey ? [] : [{ relname: table + '_pkey', indisprimary: true, indisunique: true, names: ['sku','tenant'] }]),
      ...(state.extraIndex ? [{ relname: 'extra', indisprimary: false, indisunique: false, names: ['amount'] }] : []),
    ] };
    if (text.includes('FROM pg_constraint con')) return { rows: state.missingParts ? [] : [
      ...foreign.flatMap(f => f.columns.map((column,i) => ({
        conname: f.name, contype: 'f', conrelid: oid, column_name: column, ref_col: f.references[i],
        ref_table: f.table, ref_schema: scope.schema,
      }))),
      ...(parent && state.incoming ? [{conname:'sibling_fk',contype:'f',conrelid:40,confrelid:oid}] : []),
    ] };
    if (text.includes('FROM pg_catalog.pg_constraint fk')) {
      const codes = { 'NO ACTION': 'a', RESTRICT: 'r', CASCADE: 'c', 'SET NULL': 'n', 'SET DEFAULT': 'd' };
      const badKey = state.specialParentKey && text.includes('opcdefault') && text.includes('idx.indclass');
      return { rows: foreign.map(f => ({ conname: f.name, confdeltype: codes[f.onDelete],
        confupdtype: codes[f.onUpdate], relname: f.table, width: f.columns.length, supported: !state.invalidForeign && !badKey })) };
    }
    if (text.startsWith('SELECT 1 FROM ONLY ')) return { rows: (parent ? state.populatedParent : state.nonempty) ? [{ count: 1 }] : [] };
    if (text === 'COMMIT' && state.failCommit) throw Error('private connection details');
    if (text === 'ROLLBACK' && state.failRollback) throw Error('no rollback response');
    return { rows: [], command: text.split(' ')[0] };
  });
  const run = db.capabilities['sql.schema-create'] as SqlSchemaCreate;
  const { signal } = controller;
  const source = () => run({ ...scope, action: 'source' }, signal);
  const reference = async (table = 'catalog') => {
    const ref = await run({ ...scope, table, action: 'reference' }, signal);
    if (ref.kind !== 'reference') throw Error('Missing reference');
    return { ...ref, kind: 'existing' as const, table };
  };
  const plan = async (input: CreateDefinition = definition) => {
    const probe = await run({ ...scope, action: 'probe', definition: input }, signal);
    if (probe.kind !== 'missing') throw Error('Missing namespace proof');
    return { ...scope, action: 'create' as const, sql: probe.sql, indexSql: probe.indexSql,
      expected: probe.identity, definition: input, parents: [] };
  };
  return { db, state, seen, connected, closed, run, signal, controller, source, reference, plan };
}

afterEach(() => vi.restoreAllMocks());

describe('PostgreSQL cyclic table deployment',()=>{
  async function prepare(f:ReturnType<typeof fixture>,external=false) {
    const members:CycleMember[]=[];
    const {database,schema}=scope;
    const group=new Set(['items','catalog']);
    for (const table of group) {
      const foreignKeys:CreateDefinition['foreignKeys']=table==='items' ? child.foreignKeys :
        [{...child.foreignKeys[0],name:'FK_items',table:'items'}];
      if (external && table==='catalog') foreignKeys.push({...child.foreignKeys[0],name:'FK_vendor',table:'inventory'});
      const def={...(table==='items'?indexed:definition),foreignKeys};
      const target={database,schema,table};
      const proof=await f.run({...target,action:'probe',definition:def},f.signal);
      if(proof.kind!=='missing')throw Error('Missing proof');
      f.state.cyclic.set(table,foreignKeys);
      members.push({table,definition:def,expected:proof.identity,...cycleStatements('postgresql',target,def,group)});
    }
    f.seen.length=0;
    return {run:f.db.capabilities['sql.schema-cycle'] as SqlSchemaCycle,plan:{database,schema,members}};
  }

  it('creates indexes before adding the cross-table constraints and verifies both tables in one transaction',async()=>{
    const f=fixture(),{run,plan}=await prepare(f,true);
    const parent=await f.reference('inventory');
    expect(await run({action:'probe',...plan},f.signal)).toEqual({kind:'ready'});
    expect(f.seen.some(q=>/^(CREATE|ALTER)/.test(q))).toBe(false);
    f.seen.length=0;
    const result=await run({action:'create',...plan,parents:[parent]},f.signal);
    expect(result).toEqual({kind:'created',tables:plan.members.map(({table,definition})=>({
      table,identity:expect.stringMatching(/^[0-9a-f]{64}$/),definition,rows:0,
    }))});
    const [items,catalog]=plan.members;
    expect(f.seen.filter(q=>/^(BEGIN|CREATE|ALTER|COMMIT|ROLLBACK)/.test(q))).toEqual([
      'BEGIN',items.sql,...indexSql,catalog.sql,items.alterSql,catalog.alterSql,'COMMIT',
    ]);
    expect(f.seen.filter(q=>q==='LOCK TABLE ONLY "audit"."inventory" IN ACCESS EXCLUSIVE MODE')).toHaveLength(2);
    expect(f.seen.filter(q=>q.startsWith('SELECT 1 FROM ONLY'))).toEqual([
      'SELECT 1 FROM ONLY "audit"."items" LIMIT 1','SELECT 1 FROM ONLY "audit"."catalog" LIMIT 1',
    ]);
  });

  it('only exposes the group writer on writable native PostgreSQL sessions',()=>{
    for (const config of [{type:'kingbase'},{type:'opengauss'},{type:'postgresql',readOnly:true}]) {
      const db=new PostgresAdapter(config as ConnectionConfig,'127.0.0.1',0);
      expect(db.capabilities['sql.schema-cycle']).toBeUndefined();
    }
  });

  it('blocks ALTER triggers or an occupied final name before the first DDL',async()=>{
    const f=fixture(),{run,plan}=await prepare(f);
    for (const trigger of [true,false]) {
      f.state.alterTrigger=trigger;
      f.state.taken=trigger?'':'catalog';
      await expect(run({action:'probe',...plan},f.signal)).rejects.toThrow();
      await expect(run({action:'create',...plan,parents:[]},f.signal)).rejects.toThrow();
    }
    expect(f.seen.some(q=>/^(CREATE|ALTER)/.test(q))).toBe(false);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it.each(['alter','parent','foreign','rows','commit','rollback'])('checks receipts on late %s failure',async failure=>{
    const f=fixture(),{run,plan}=await prepare(f,true);
    const parent=await f.reference('inventory');
    f.state.failAlter=failure==='alter'||failure==='rollback'?'catalog':'';
    f.state.failRollback=failure==='rollback';
    f.state.driftAfterAlter=failure==='parent';
    f.state.invalidForeign=failure==='foreign';
    f.state.populatedParent=failure==='rows';
    f.state.failCommit=failure==='commit';
    const result=run({action:'create',...plan,parents:[parent]},f.signal);
    if (failure==='commit'||failure==='rollback') {
      await expect(result).rejects.toThrow(failure==='commit'?/提交结果未知/:/PostgreSQL/);
    } else {
      expect(await result).toEqual({kind:'partial',statuses:[
        'rolled-back','rolled-back','rolled-back',failure==='alter'?'failed':'rolled-back',
      ]});
    }
    expect(f.seen.filter(q=>q.startsWith('ALTER TABLE'))).toHaveLength(2);
    expect(f.seen.at(-1)).toBe(failure==='commit'?'COMMIT':'ROLLBACK');
  });

  it('counts each table with its indexes as a single step and leaves subsequent statements unattempted',async()=>{
    const f=fixture(),{run,plan}=await prepare(f);
    f.state.indexError='by_amount';
    expect(await run({action:'create',...plan,parents:[]},f.signal)).toEqual({
      kind:'partial',statuses:['failed','not-run','not-run','not-run'],
    });
    expect(f.seen.some(text=>text===plan.members[1].sql || text.startsWith('ALTER TABLE'))).toBe(false);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });
});

describe('PostgreSQL missing-table creation', () => {
  it('inspects an existing parent read-only and requires REFERENCES independently of source inspection', async () => {
    const f = fixture();
    f.state.populatedParent = true;
    const parent = await f.reference();
    const before = await f.run({ ...scope, table:'catalog', action:'source' }, f.signal);
    expect(parent).toMatchObject({definition,identity:before.identity,revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
    expect(f.seen).toContain('LOCK TABLE ONLY "audit"."catalog" IN ACCESS SHARE MODE');
    f.state.incoming = true;
    expect(await f.reference()).toEqual(parent);
    expect(await f.run({ ...scope, table:'catalog', action:'source' }, f.signal)).not.toEqual(before);
    f.state.canReference = false;
    await expect(f.reference()).rejects.toThrow(/PostgreSQL/);
    expect(await f.source()).toMatchObject({kind:'source'});
    expect(f.seen.some(sql => /^(CREATE |SELECT 1 FROM ONLY |BEGIN$)/.test(sql))).toBe(false);
  });

  it('locks a populated existing parent and permits another incoming child before creating this one', async () => {
    const f = fixture();
    f.state.populatedParent = true;
    const parent = await f.reference(), plan = await f.plan(child);
    f.state.incoming = true;
    f.state.foreignKeys = child.foreignKeys;
    const {kind:_,revision:__,...legacy} = parent;
    for (const invalid of [legacy,{...parent,revision:undefined},{...parent,kind:'created'}]) {
      await expect(f.run({...plan,parents:[invalid]} as unknown as CreateRequest,f.signal)).rejects.toThrow();
    }
    expect(f.seen.some(sql=>sql.startsWith('CREATE '))).toBe(false);
    expect(await f.run({...plan,parents:[parent]},f.signal)).toMatchObject({kind:'created',rows:0});
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    expect(transaction.slice(0,transaction.indexOf(plan.sql))).toContain('LOCK TABLE ONLY "audit"."catalog" IN ACCESS EXCLUSIVE MODE');
    expect(transaction).not.toContain('SELECT 1 FROM ONLY "audit"."catalog" LIMIT 1');
    expect(transaction.at(-1)).toBe('COMMIT');
  });

  it.each(['identity','revision','definition','references'] as const)(
    'rechecks the existing parent under lock before the first CREATE (%s)', async fault => {
      const f = fixture();
      const parent = await f.reference(), plan = await f.plan(child);
      f.state.foreignKeys = child.foreignKeys;
      if (fault === 'identity') parent.identity = '0'.repeat(64);
      if (fault === 'revision') f.state.parentVersion++;
      if (fault === 'definition') parent.definition.columns[2].nullable = false;
      if (fault === 'references') f.state.canReference = false;
      await expect(f.run({...plan,parents:[parent]},f.signal)).rejects.toThrow();
      expect(f.seen).toContain('LOCK TABLE ONLY "audit"."catalog" IN ACCESS EXCLUSIVE MODE');
      expect(f.seen.some(sql=>sql.startsWith('CREATE '))).toBe(false);
      expect(f.seen.at(-1)).toBe('ROLLBACK');
    });

  it('reads named outgoing constraints in name order without reordering the column pairs', async () => {
    const f = fixture(true);
    const self = { ...child.foreignKeys[0], name:'parent_sku', table:scope.table, onDelete:'NO ACTION' as const };
    f.state.foreignKeys = [self, ...child.foreignKeys];
    expect(await f.source()).toMatchObject({ definition: { ...child, foreignKeys: [...child.foreignKeys, self] } });
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('probes without a parent, then locks and verifies each external parent before creating a child', async () => {
    const f = fixture();
    const plan = await f.plan(child);
    expect(plan.sql).toContain('CONSTRAINT "FK_catalog" FOREIGN KEY ("sku", "tenant") ' +
      'REFERENCES "audit"."catalog" ("sku", "tenant") ON DELETE CASCADE ON UPDATE RESTRICT');
    expect(f.seen.some(s => s.startsWith('LOCK TABLE'))).toBe(false);
    const parent = await f.run({ ...scope, table:'catalog', action:'source' },f.signal);
    if (parent.kind !== 'source') throw Error('Missing parent');
    f.state.foreignKeys = child.foreignKeys;
    const approval = { ...plan, parents:[{ kind:'created' as const, table:'catalog', identity:parent.identity, definition:parent.definition }] };
    expect(await f.run(approval, f.signal)).toMatchObject({kind:'created',definition:child,rows:0});
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    const lock = 'LOCK TABLE ONLY "audit"."catalog" IN ACCESS EXCLUSIVE MODE';
    expect(transaction.slice(0,transaction.indexOf(plan.sql))).toContain(lock);
    expect(transaction.at(-1)).toBe('COMMIT');
  });

  it.each(['identity','definition','references','rows'] as const)(
    'refuses a stale or unauthorized parent before DDL (%s)', async fault => {
      const f = fixture();
      const plan = await f.plan(child);
      const parent = await f.run({ ...scope, table:'catalog', action:'source' }, f.signal);
      if (parent.kind !== 'source') throw Error('Missing parent');
      f.state.foreignKeys = child.foreignKeys;
      if (fault === 'identity') f.state.parentOid++;
      if (fault === 'definition') f.state.changedParent = true;
      if (fault === 'references') f.state.canReference = false;
      if (fault === 'rows') f.state.populatedParent = true;
      await expect(f.run({ ...plan, parents:[{kind:'created',table:'catalog',identity:parent.identity,definition}] },f.signal)).rejects.toThrow();
      expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
      expect(f.seen.at(-1)).toBe('ROLLBACK');
    });

  it('requires no external approval for self-references and rolls back if enforcement cannot be proved', async () => {
    const f = fixture();
    const self = { ...child.foreignKeys[0], table:scope.table };
    f.state.foreignKeys = [self];
    const plan = await f.plan({ ...child, foreignKeys:[self] });
    f.state.invalidForeign = true;
    await expect(f.source()).rejects.toThrow();
    await expect(f.run(plan,f.signal)).rejects.toThrow();
    expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql]);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('rejects incomplete key pairs and a nondefault parent operator class at source inspection', async () => {
    const f = fixture(true);
    f.state.foreignKeys = child.foreignKeys;
    f.state.missingParts = true;
    await expect(f.source()).rejects.toThrow();
    f.state.missingParts = false;
    f.state.specialParentKey = true;
    await expect(f.source()).rejects.toThrow();
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('locks external parents only once in first appearance order, rejecting missing, duplicate or reordered proofs', async () => {
    const f = fixture();
    const key = child.foreignKeys[0];
    const foreignKeys: CreateDefinition['foreignKeys'] = [
      {...key,name:'A',table:'inventory',onDelete:'SET NULL'},
      {...key,name:'B',table:'catalog',onUpdate:'SET DEFAULT'},
      {...key,name:'C',table:'inventory',onDelete:'NO ACTION'},
    ];
    f.state.foreignKeys = foreignKeys;
    const plan = await f.plan({...child,foreignKeys});
    const result = await f.run({ ...scope, table:'inventory', action:'source' },f.signal);
    if (result.kind !== 'source') throw Error('Missing parent');
    const parents = [{kind:'created' as const,table:'inventory',identity:result.identity,definition:result.definition},
      await f.reference()];
    for (const invalid of [[], [parents[0]], [...parents,parents[0]], [...parents].reverse()]) {
      await expect(f.run({...plan,parents:invalid},f.signal)).rejects.toThrow();
    }
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    expect(await f.run({...plan,parents},f.signal)).toMatchObject({kind:'created',definition:{foreignKeys}});
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    expect(transaction.slice(0,transaction.indexOf(plan.sql)).filter(s=>s.startsWith('LOCK TABLE'))).toEqual([
      'LOCK TABLE ONLY "audit"."inventory" IN ACCESS EXCLUSIVE MODE',
      'LOCK TABLE ONLY "audit"."catalog" IN ACCESS EXCLUSIVE MODE',
    ]);
  });

  it('accepts the PostgreSQL transaction clock and refuses arbitrary functions and casts',async()=>{
    const f=fixture();
    const columns:CreateDefinition['columns']=[...definition.columns,{
      name:'created',type:'timestamp(3) with time zone',nullable:false,
      defaultValue:{kind:'clock',value:'now',precision:null},
    }];
    f.state.columns=columns;
    f.state.defaults.set('created','now()');
    expect(await f.source()).toMatchObject({definition:{columns}});
    expect((await f.plan({...definition,columns})).sql).toContain('DEFAULT pg_catalog.now()');
    for(const expr of ['clock_timestamp()','audit.now()','now()::date','CURRENT_TIMESTAMP(7)',
        'CURRENT_TIMESTAMP(3) + interval \'1 day\'','CURRENT_DATE','LOCALTIME(3)']){
      f.state.defaults.set('created',expr);
      await expect(f.source()).rejects.toThrow(/PostgreSQL/);
    }
    expect(f.seen.some(sql=>sql.startsWith('CREATE '))).toBe(false);
  });

  it('decodes only typed constant defaults and replays apostrophes and backslashes literally', async () => {
    const f = fixture();
    const defaults: CreateDefinition = { ...definition, columns: [
      { ...definition.columns[0], defaultValue: { kind: 'number', value: '-1' } },
      { ...definition.columns[1], defaultValue: { kind: 'text', value: "中\\'文" } },
      { ...definition.columns[2], defaultValue: { kind: 'number', value: '-0.10' } },
      { name: 'stock', type: 'smallint', nullable: true, defaultValue: { kind: 'number', value: '2' } },
      { name: 'units', type: 'bigint', nullable: true, defaultValue: { kind: 'number', value: '9223372036854775807' } },
      { name: 'tax', type: 'numeric', nullable: true, defaultValue: { kind: 'number', value: '2.50' } },
      { name: 'title', type: 'character varying(20)', nullable: true, defaultValue: { kind: 'text', value: '' } },
      { name: 'tag', type: 'character varying', nullable: true, defaultValue: { kind: 'text', value: '字' } },
      { name: 'enabled', type: 'boolean', nullable: false, defaultValue: { kind: 'boolean', value: 'false' } },
    ] };
    f.state.columns = defaults.columns;
    f.state.defaults = new Map([
      ['tenant', "'-1'::integer"], ['sku', "'中\\''文'::text"], ['amount', "'-0.10'::numeric"],
      ['stock', '2'], ['units', "'9223372036854775807'::bigint"], ['tax', '2.50'],
      ['title', "''::character varying"], ['tag', "'字'::character varying"], ['enabled', 'false'],
    ]);
    expect(await f.source()).toMatchObject({ definition: defaults });
    const plan = await f.plan(defaults);
    expect(plan.sql).toContain(`"tenant" integer NOT NULL DEFAULT -1, "sku" text NOT NULL DEFAULT '中\\''文'`);
    expect(plan.sql).toContain('"enabled" boolean NOT NULL DEFAULT FALSE');
    expect(await f.run(plan, f.signal)).toMatchObject({ kind: 'created', definition: defaults });
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    expect(transaction.slice(0, transaction.indexOf(plan.sql))).toContain('SET LOCAL standard_conforming_strings = on');
    expect(transaction.slice(0, transaction.indexOf(plan.sql))).toContain("SET LOCAL client_encoding = 'UTF8'");
  });

  it('refuses executable, unrepresentable and lossy defaults before issuing a target statement', async () => {
    const f = fixture();
    for (const [column, expression] of [
      ['tenant', '(1 + 2)'], ['tenant', "'9223372036854775807'::bigint"], ['tenant', '1.5'],
      ['amount', '0.001'], ['amount', '1e9'], ['amount', "'NaN'::numeric"], ['amount', '(1)::numeric(4,2)'],
      ['sku', "now()::text"], ['sku', "'a'::text || 'b'::text"], ['sku', "'x\nx'::text"],
      ['sku', "'a'::text; SELECT 'b'::text"], ['sku', "'a'::text COLLATE \"C\""],
    ]) {
      f.state.defaults = new Map([[column, expression]]);
      await expect(f.source()).rejects.toThrow(/PostgreSQL/);
    }
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('rejects default drift even if both values are independently supported', async () => {
    const f = fixture();
    const plan = await f.plan();
    f.state.defaults.set('tenant', '5');
    await expect(f.run(plan, f.signal)).rejects.toThrow(/PostgreSQL/);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('uses locked source inspection with original PK order and identical schema-session identity', async () => {
    for (const type of ['kingbase','opengauss']) {
      const db = new PostgresAdapter({ type } as ConnectionConfig, '127.0.0.1', 0);
      expect(db.capabilities['sql.schema-create']).toBeUndefined();
    }
    const f = fixture(true);
    const source = await f.source();
    expect(source).toMatchObject({ kind: 'source', definition, identity: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const inspect = f.db.capabilities['sql.schema-session'] as SqlSchemaSession;
    await inspect({ ...scope, write: false }, async s => {
      const { identity, revision } = await s.inspect();
      expect(source).toMatchObject({ identity, revision });
    }, f.signal);
    f.state.noKey = true;
    expect(await f.source()).toMatchObject({ definition: { ...definition, primaryKey: [] } });
    await expect(f.plan()).rejects.toThrow(/只读/);
    await expect(f.reference()).rejects.toThrow(/只读/);
    await expect(f.run({ ...scope, action: 'create', definition, expected: '0'.repeat(64), sql: '', indexSql: [], parents: [] },
      f.signal)).rejects.toThrow(/只读/);
    expect(f.seen).toContain('LOCK TABLE ONLY "audit"."items" IN ACCESS SHARE MODE');
    expect(f.seen).not.toContain('BEGIN');
  });

  it('retains key order but sorts ordinary indexes by code units even when catalog order differs', async () => {
    const f = fixture(true);
    f.state.ordinary = [...indexed.indexes].reverse();
    expect(await f.source()).toMatchObject({ kind: 'source', definition: indexed });
    f.state.noKey = true;
    expect(await f.source()).toMatchObject({ definition: { ...indexed, primaryKey: [] } });
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('distinguishes constraint indexes from standalone unique indexes without extending ALTER', async () => {
    const f = fixture();
    const owned = uniqueDefinition.uniqueConstraints.map(c => ({ name: c.name!, columns: c.columns, unique: true })).reverse();
    f.state.backed = owned.map(i => i.name);
    f.state.ordinary = [...owned, ...uniqueDefinition.indexes].reverse();
    expect(await f.source()).toMatchObject({ definition: uniqueDefinition });
    const inspect = f.db.capabilities['sql.schema-session'] as SqlSchemaSession;
    await inspect({ ...scope, write: false }, async s => {
      expect((await s.inspect()).addableIndexes).toEqual(['by_amount']);
    }, f.signal);
    const plan = await f.plan(uniqueDefinition);
    expect(plan.sql).toContain('PRIMARY KEY ("sku", "tenant"), CONSTRAINT "SkuOnce" UNIQUE ("sku"), ' +
      'CONSTRAINT "per_tenant" UNIQUE ("tenant", "amount")');
    expect(plan.indexSql).toEqual([uniqueSql, indexSql[1]]);
    f.state.ordinary = owned;
    f.state.taken = 'per_tenant';
    await expect(f.plan(uniqueDefinition)).rejects.toThrow();
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    f.state.taken = '';
    expect(await f.run(plan, f.signal)).toMatchObject({ kind: 'created', definition: uniqueDefinition });
    expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, ...plan.indexSql]);
    expect(f.seen.at(-1)).toBe('COMMIT');
  });

  it('rejects non-reproducible source features, uncertified indexes and wrong database', async () => {
    const f = fixture();
    await expect(f.run({ ...scope, database: 'other', action: 'source' }, f.signal)).rejects.toThrow();
    expect(f.connected).not.toHaveBeenCalled();
    f.state.special = true;
    await expect(f.source()).rejects.toThrow();
    f.state.special = false;
    f.state.extraIndex = true;
    await expect(f.source()).rejects.toThrow();
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('refuses ambiguous ownership, deferred constraints and NULLS NOT DISTINCT semantics', async () => {
    const f = fixture(true);
    f.state.ordinary = uniqueDefinition.indexes;
    for (const names of [['missing'], ['by_amount'], ['BySku', 'BySku']]) {
      f.state.backed = names;
      await expect(f.source()).rejects.toThrow();
    }
    f.state.backed = ['BySku'];
    f.state.deferrable = true;
    await expect(f.source()).rejects.toThrow();
    f.state.deferrable = false;
    f.state.nullsNotDistinct = true;
    await expect(f.source()).rejects.toThrow();
    f.state.backed = [];
    await expect(f.source()).rejects.toThrow();
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('rolls back if a named constraint was read back as a standalone unique index', async () => {
    const f = fixture();
    const plan = await f.plan({ ...definition, uniqueConstraints: [{ name: 'once', columns: ['sku'] }] });
    f.state.ordinary = [{ name: 'once', columns: ['sku'], unique: true }];
    await expect(f.run(plan, f.signal)).rejects.toThrow(/PostgreSQL/);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
    expect(f.seen).not.toContain('COMMIT');
  });

  it('rejects an otherwise ordinary index owned by or dependent on an extension', async () => {
    const f = fixture(true);
    f.state.ordinary = indexed.indexes;
    f.state.extensionIndex = true;
    await expect(f.source()).rejects.toThrow(/PostgreSQL/);
    expect(f.seen.at(-1)).toBe('ROLLBACK');
  });

  it('creates the table and sorted indexes separately, then reads back the complete definition in the same transaction', async () => {
    const f = fixture();
    const empty = await f.plan();
    const plan = await f.plan(indexed);
    expect(plan.sql).toBe(empty.sql);
    expect(empty.indexSql).toEqual([]);
    expect(plan.indexSql).toEqual(indexSql);
    expect(plan.expected).not.toBe(empty.expected);
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    await expect(f.run({ ...plan, expected: empty.expected }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, indexSql: [...indexSql].reverse() }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, indexSql: [indexSql[0] + '; SELECT 1', indexSql[1]] }, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
    expect(await f.run(plan, f.signal)).toMatchObject({ kind: 'created', rows: 0, definition: indexed });
    const transaction = f.seen.slice(f.seen.lastIndexOf('BEGIN'));
    expect(transaction.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, ...indexSql]);
    expect(transaction.findIndex(s => s.startsWith('SELECT 1 FROM ONLY '))).toBeGreaterThan(transaction.indexOf(indexSql[1]));
    expect(transaction.at(-1)).toBe('COMMIT');
  });

  it('guards every relation name and refuses CREATE INDEX event triggers before DDL', async () => {
    const f = fixture();
    const plan = await f.plan(indexed);
    for (const name of ['items', 'items_pkey', 'BySku', 'by_amount']) {
      f.state.taken = name;
      await expect(f.plan(indexed)).rejects.toThrow();
      await expect(f.run(plan, f.signal)).rejects.toThrow();
    }
    f.state.taken = '';
    f.state.indexTrigger = true;
    await expect(f.plan(indexed)).rejects.toThrow();
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('rejects missing or noncanonical definition entries and legacy create requests', async () => {
    const f = fixture();
    const { columns, primaryKey } = definition;
    await expect(f.plan({ columns, primaryKey } as CreateDefinition)).rejects.toThrow();
    const { uniqueConstraints: _, ...oldDefinition } = definition;
    await expect(f.plan(oldDefinition as CreateDefinition)).rejects.toThrow();
    const { foreignKeys: _fk, ...withoutForeignKeys } = definition;
    await expect(f.plan(withoutForeignKeys as CreateDefinition)).rejects.toThrow();
    const key = child.foreignKeys[0];
    for (const foreignKeys of [[{...key,name:null}],[{...key,name:'items_pkey'}],[{...key,table:'bad.schema'}],
      [{...key,references:['sku']}],[{...key,onDelete:'CASCADE; SELECT 1'}],[key,key]]) {
      await expect(f.plan({...definition, foreignKeys} as CreateDefinition)).rejects.toThrow();
    }
    const oldColumns = columns.map(({name,type,nullable}) => ({name,type,nullable}));
    await expect(f.plan({ ...definition, columns: oldColumns } as CreateDefinition)).rejects.toThrow();
    for (const uniqueConstraints of [
      [{ name: null, columns: ['sku'] }], [{ name: 'items_pkey', columns: ['sku'] }],
      [{ name: 'BySku', columns: ['amount'] }], [{ name: 'dup', columns: primaryKey }],
      [...uniqueDefinition.uniqueConstraints].reverse(),
    ]) await expect(f.plan({ ...indexed, uniqueConstraints })).rejects.toThrow();
    for (const indexes of [
      [...indexed.indexes].reverse(), [...indexed.indexes, indexed.indexes[1]],
      [{ name: 'items_pkey', columns: ['sku'], unique: false }], [{ name: 'items', columns: ['amount'], unique: false }],
      [{ name: 'bad', columns: ['unknown'], unique: true }], [{ name: 'bad', columns: ['sku', 'sku'], unique: true }],
      [{ name: 'partial', columns: ['sku'], unique: true, where: 'amount > 0' }],
      [{ name: 'extra', columns: ['sku'], unique: false, include: ['tenant'] }],
      [{ name: 'old', columns: ['sku'] }],
      [{ name: 'desc', columns: ['sku DESC'], unique: false }], [{ name: 'expression', columns: ['lower(sku)'], unique: true }],
    ]) await expect(f.plan({ ...definition, indexes } as CreateDefinition)).rejects.toThrow();
    expect(f.connected).not.toHaveBeenCalled();
    const { indexSql: _index, ...legacy } = await f.plan();
    await expect(f.run(legacy as never, f.signal)).rejects.toThrow();
    const { parents: _parents, ...withoutParents } = await f.plan();
    await expect(f.run(withoutParents as never, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE '))).toBe(false);
  });

  it('closes the transaction without executing the next index or committing after cancellation', async () => {
    const f = fixture();
    const plan = await f.plan(indexed);
    f.state.cancelAfterIndex = true;
    await expect(f.run(plan, f.signal)).rejects.toMatchObject({ name: 'AbortError' });
    expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, indexSql[0]]);
    expect(f.seen).not.toContain('COMMIT');
    expect(f.closed.mock.calls.length).toBe(f.connected.mock.calls.length);
  });

  it.each(['reverseColumns','notedIndex','unique','indexError'] as const)(
    'rolls back every statement on a later index failure or incomplete readback (%s)', async fault => {
      const f = fixture();
      const plan = await f.plan(indexed);
      if (fault === 'indexError') f.state.indexError = 'by_amount';
      else f.state[fault] = true;
      await expect(f.run(plan, f.signal)).rejects.toThrow(/PostgreSQL/);
      expect(f.seen.filter(s => s.startsWith('CREATE '))).toEqual([plan.sql, ...indexSql]);
      expect(f.seen.at(-1)).toBe('ROLLBACK');
      expect(f.seen).not.toContain('COMMIT');
    });

  it('does not lock a missing relation, regenerates SQL and checks the empty table before commit', async () => {
    const f = fixture();
    const plan = await f.plan();
    expect(plan.sql).toMatch(/^CREATE TABLE "audit"\."items" /);
    expect(plan.sql).not.toMatch(/IF NOT EXISTS|;/i);
    expect(f.seen.some(s => /^(LOCK TABLE|CREATE TABLE)/.test(s))).toBe(false);
    expect(f.seen.join(' ')).toMatch(/pg_type/);
    const result = await f.run(plan, f.signal);
    expect(result).toMatchObject({ kind: 'created', rows: 0, definition, identity: expect.stringMatching(/^[a-f0-9]{64}$/) });
    const create = f.seen.indexOf(plan.sql);
    expect(create).toBeGreaterThan(f.seen.indexOf('BEGIN'));
    expect(f.seen.findIndex(s => s.startsWith('SELECT 1 FROM ONLY '))).toBeGreaterThan(create);
    expect(f.seen.at(-1)).toBe('COMMIT');
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.filter(s => s === plan.sql)).toHaveLength(1);
  });

  it('fails before DDL for tampering, cancellation, occupied names or a replaced schema', async () => {
    const f = fixture();
    const plan = await f.plan();
    await expect(f.run({ ...plan, sql: plan.sql + '; DROP TABLE t' }, f.signal)).rejects.toThrow();
    await expect(f.run({ ...plan, schema: 'elsewhere' }, f.signal)).rejects.toThrow();
    f.state.namespace++;
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    f.state.occupied = true;
    await expect(f.plan()).rejects.toThrow();
    f.controller.abort();
    await expect(f.run(plan, f.signal)).rejects.toThrow();
    expect(f.seen.some(s => s.startsWith('CREATE TABLE'))).toBe(false);
    expect(f.closed.mock.calls.length).toBe(f.connected.mock.calls.length);
  });

  it.each(['changeAfterCreate','nonempty','wrongType','nativeError','failCommit'] as const)(
    'rolls back or declares commit uncertainty for %s without exposing SQL', async fault => {
      const f = fixture();
      const plan = await f.plan();
      f.state[fault] = true;
      await expect(f.run(plan, f.signal)).rejects.toThrow(fault === 'failCommit' ? /^提交结果未知/ : /PostgreSQL/);
      expect(f.seen.at(-1)).toBe(fault === 'failCommit' ? 'COMMIT' : 'ROLLBACK');
      expect(f.seen.filter(s => s === plan.sql)).toHaveLength(1);
    });
});
