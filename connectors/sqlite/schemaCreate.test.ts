import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { CreateDefinition, CreateRequest, SqlSchemaCreate } from '../../drivers/schemaCreate';
import type { CycleMember, SqlSchemaCycle } from '../../drivers/schemaCycle';
import { SqliteAdapter } from './adapter';

vi.mock('sql.js/dist/sql-wasm.wasm?url&inline', async () => {
  const { createRequire } = await import('node:module');
  const path = createRequire(import.meta.url).resolve('sql.js/dist/sql-wasm.wasm');
  return { default: 'data:application/wasm;base64,' + (await readFile(path)).toString('base64') };
});

const signal = new AbortController().signal;
const simple: CreateDefinition = { columns: [
  { name: 'id', type: 'INTEGER', nullable: true, defaultValue: null },
  { name: 'label', type: 'TEXT', nullable: true, defaultValue: null },
], primaryKey: ['id'], uniqueConstraints: [], indexes: [], foreignKeys: [] };
const related: CreateDefinition = { ...simple, foreignKeys: [
  {name:null, columns:['id'], table:'parent', references:['id'], onDelete:'CASCADE', onUpdate:'NO ACTION'},
] };
const indexed: CreateDefinition = { ...simple, indexes: [
  { name: 'Z_label', columns: ['label'], unique: false },
  { name: 'a_composite', columns: ['label', 'id'], unique: false },
] };

async function fixture(filePath = ':memory:', readOnly = false) {
  const adapter = new SqliteAdapter({ type: 'sqlite', filePath, readOnly } as ConnectionConfig);
  await adapter.connect();
  const native = () => (adapter as unknown as { db: import('sql.js').Database }).db;
  const create = adapter.capabilities['sql.schema-create'] as SqlSchemaCreate;
  const session = adapter.capabilities['sql.schema-session'] as SqlSchemaSession;
  const source = (table: string) => create({ action: 'source', database: 'main', table }, signal);
  async function proof(table: string) {
    const observed = await source(table);
    if (observed.kind !== 'source') throw Error('Missing source');
    return {table,identity:observed.identity,definition:observed.definition};
  }
  async function reference(table: string) {
    const ref = await create({ action:'reference', database:'main', table }, signal);
    if (ref.kind !== 'reference') throw Error('Missing reference');
    return {...ref,kind:'existing' as const,table};
  }
  async function plan(table: string, definition = simple) {
    const target = { database: 'main', table, definition };
    const result = await create({ action: 'probe', ...target }, signal);
    if (result.kind !== 'missing') throw Error('Missing probe result');
    return { action: 'create' as const, ...target, expected: result.identity, sql: result.sql, indexSql: result.indexSql, parents: [] };
  }
  async function createParent(table: string, definition = simple) {
    const made = await create(await plan(table,definition),signal);
    if (made.kind !== 'created') throw Error('Missing parent');
    return {kind:'created' as const,table,identity:made.identity,definition:made.definition};
  }
  return { adapter, native, source, proof, reference, plan, session, create, createParent, close: () => adapter.disconnect() };
}

describe('SQLite cyclic table deployment', () => {
  async function prepare(db:Awaited<ReturnType<typeof fixture>>, external=false) {
    const members:CycleMember[]=[];
    for(const [table,parent,column] of [['staff','teams','team_id'],['teams','staff','lead_id']]) {
      const definition:CreateDefinition={
        ...simple,
        columns:[...simple.columns,{...simple.columns[0],name:column}],
        indexes:[{name:'by_'+column,columns:[column],unique:false}],
        foreignKeys:[{name:'fk_'+column,columns:[column],table:parent,references:['id'],onDelete:'SET NULL',onUpdate:'CASCADE'},
          ...(external && table==='teams'?related.foreignKeys:[])],
      };
      const {expected,sql,indexSql}=await db.plan(table,definition);
      members.push({table,definition,expected,sql,indexSql,alterSql:null});
    }
    return {database:'main',members};
  }

  it('creates all inline references on one private copy and retains both checks for later data', async()=>{
    const db=await fixture();
    try {
      const run=db.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
      db.native().run("CREATE TABLE parent(id INTEGER PRIMARY KEY,label TEXT); INSERT INTO parent VALUES(7,'original')");
      const plan=await prepare(db,true),parent=await db.reference('parent');
      const original=db.native(), staged=vi.spyOn(original,'export');
      expect(await run({action:'probe',...plan},signal)).toEqual({kind:'ready'});
      await expect(run({action:'create',...plan,parents:[{...parent,revision:'a'.repeat(64)}]},signal)).rejects.toThrow();
      expect(staged).not.toHaveBeenCalled();
      const result=await run({action:'create',...plan,parents:[parent]},signal);
      expect(staged).toHaveBeenCalledTimes(1);
      expect(result).toEqual({kind:'created',tables:plan.members.map(({table,definition})=>({
        table,identity:expect.stringMatching(/^[a-f0-9]{64}$/),definition,rows:0,
      }))});
      expect(await db.reference('parent')).toEqual(parent);
      expect(db.native().exec('SELECT * FROM parent')[0].values).toEqual([[7,'original']]);
      expect(()=>db.native().run('INSERT INTO staff(id,team_id) VALUES(2,7)')).toThrow(/FOREIGN KEY/);
      expect(()=>db.native().run('INSERT INTO teams(id,lead_id) VALUES(7,2)')).toThrow(/FOREIGN KEY/);
      db.native().run('INSERT INTO teams(id) VALUES(7); INSERT INTO staff(id,team_id) VALUES(2,7); UPDATE teams SET lead_id=2');
      expect(db.native().exec('PRAGMA foreign_key_check')).toEqual([]);
    } finally {await db.close();}
  });

  it('rejects an occupied or externally referenced last member before staging any table',async()=>{
    for(const ddl of ['CREATE TABLE teams(id INTEGER PRIMARY KEY)',
      'CREATE TABLE elsewhere (id INTEGER REFERENCES TeAmS(id))','CREATE INDEX by_lead_id ON parent(id)']) {
      const db=await fixture();
      try {
        db.native().run('CREATE TABLE parent(id INTEGER PRIMARY KEY)');
        const run=db.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
        const plan=await prepare(db);
        db.native().run(ddl);
        const staged=vi.spyOn(db.native(),'export');
        await expect(run({action:'probe',...plan},signal)).rejects.toThrow();
        await expect(run({action:'create',...plan,parents:[]},signal)).rejects.toThrow();
        expect(staged).not.toHaveBeenCalled();
        expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='staff'")).toEqual([]);
      } finally {await db.close();}
    }
  });

  it('requires every namespace proof and verifies foreign keys before touching the live database',async()=>{
    const db=await fixture();
    try {
      const run=db.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
      const plan=await prepare(db),stale=structuredClone(plan);
      stale.members[1].expected='e'.repeat(64);
      const staged=vi.spyOn(db.native(),'export');
      await expect(run({action:'probe',...stale},signal)).rejects.toThrow();
      await expect(run({action:'create',...stale,parents:[]},signal)).rejects.toThrow();
      db.native().run('PRAGMA foreign_keys=OFF');
      await expect(run({action:'create',...plan,parents:[]},signal)).rejects.toThrow(/外键检查/);
      expect(staged).not.toHaveBeenCalled();
      expect(db.native().exec('PRAGMA foreign_keys')[0].values).toEqual([[0]]);
    } finally {await db.close();}
  });

  it('discards both tables on a late index failure, a bad readback or a cancellation before publication',async()=>{
    const dir=await mkdtemp(join(tmpdir(),'connbase-sqlite-cycle-')),file=join(dir,'cycle.sqlite');
    const db=await fixture(file);
    try {
      const run=db.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
      const plan=await prepare(db);
      const original=db.native(),bytes=await readFile(file);
      const proto=Object.getPrototypeOf(original) as import('sql.js').Database,prepareSql=proto.prepare;
      for(const failure of ['index','readback','cancel']) {
        const controller=new AbortController();
        let created=false;
        const inject=vi.spyOn(proto,'prepare').mockImplementation(function(this:typeof original,sql,params) {
          if(this!==original && sql===plan.members[1].indexSql[0]) {
            created=this.exec("SELECT count(*) FROM main.sqlite_schema WHERE name IN ('staff','teams')")[0].values[0][0]===2;
            if(failure==='index')throw Error('index');
            if(failure==='cancel')controller.abort();
            else return prepareSql.call(this,'CREATE INDEX main.by_lead_id ON teams(label)');
          }
          return prepareSql.call(this,sql,params);
        });
        try {
          expect(await run({action:'create',...plan,parents:[]},controller.signal)).toEqual({
            kind:'partial',statuses:['rolled-back',failure==='index'?'failed':'rolled-back'],
          });
        }
        finally {inject.mockRestore();}
        expect(created).toBe(true);
        expect(db.native()).toBe(original);
        expect(await readFile(file)).toEqual(bytes);
      }
      expect((await run({action:'create',...plan,parents:[]},signal)).kind).toBe('created');
      const fresh=await fixture(file,true);
      try {
        expect(fresh.adapter.capabilities['sql.schema-cycle']).toBeUndefined();
        for (const {table,definition} of plan.members) expect(await fresh.source(table)).toMatchObject({definition});
      } finally {await fresh.close();}
    } finally {await db.close();await unlink(file);await rmdir(dir);}
  });

  it('never claims rollback when a save may have published the new schema',async()=>{
    const db=await fixture();
    try {
      const run=db.adapter.capabilities['sql.schema-cycle'] as SqlSchemaCycle;
      const plan=await prepare(db);
      const fail=vi.spyOn(db.adapter as unknown as {saveToDisk:()=>void},'saveToDisk')
        .mockImplementationOnce(()=>{throw Error('save interrupted');});
      try {await expect(run({action:'create',...plan,parents:[]},signal)).rejects.toThrow(/save interrupted/);}
      finally {fail.mockRestore();}
    } finally {await db.close();}
  });
});

describe('SQLite missing table deployment', () => {
  it('references an existing parent with data, preserving rows and accepting two empty children', async () => {
    const db = await fixture();
    try {
      db.native().run("CREATE TABLE parent(id INTEGER PRIMARY KEY,label TEXT); INSERT INTO parent VALUES(7,'original')");
      const snapshot = await db.proof('parent');
      const before = vi.spyOn(db.native(),'export');
      const parent = await db.reference('parent');
      expect(parent).toEqual({...snapshot,kind:'existing',revision:expect.stringMatching(/^[a-f0-9]{64}$/)});
      const first = await db.plan('child',related), second = await db.plan('sibling',related);
      const {kind:_,revision:__,...legacy} = parent;
      const changed = structuredClone(parent);
      changed.definition.columns[1].nullable = false;
      for (const invalid of [legacy,{...parent,revision:undefined},{...parent,kind:'created'},changed,
        {...parent,revision:'0'.repeat(64)},{...parent,identity:'0'.repeat(64)}]) {
        await expect(db.create({...first,parents:[invalid]} as unknown as CreateRequest,signal)).rejects.toThrow();
      }
      expect(before).not.toHaveBeenCalled();
      before.mockRestore();
      for (const plan of [first,second]) {
        expect(await db.reference('parent')).toEqual(parent);
        expect(await db.create({...plan,parents:[parent]},signal)).toMatchObject({kind:'created',rows:0});
      }
      expect(db.native().exec('SELECT * FROM parent')[0].values).toEqual([[7,'original']]);
      db.native().run('INSERT INTO child(id) VALUES(7)');
      expect(() => db.native().run('INSERT INTO sibling(id) VALUES(8)')).toThrow(/FOREIGN KEY/);
    } finally { await db.close(); }
  });

  it('rejects old reference revisions on exact root-page reuse even if the raw table snapshot is identical', async () => {
    const db = await fixture();
    try {
      const ddl = (await db.plan('parent')).sql;
      db.native().run(ddl);
      const plan = await db.plan('child',related);
      const original = await db.source('parent'), old = await db.reference('parent');
      expect((await db.adapter.executeQuery('DROP TABLE parent; ' + ddl)).hasError).toBe(false);
      expect(await db.source('parent')).toEqual(original);
      const current = await db.reference('parent');
      expect(current).toEqual({...old,revision:expect.any(String)});
      expect(current.revision).not.toBe(old.revision);
      await expect(db.create({...plan,parents:[old]},signal)).rejects.toThrow(/父表已变化/);
      expect(await db.create({...plan,parents:[current]},signal)).toMatchObject({kind:'created'});
    } finally { await db.close(); }
  });

  it('rechecks reference metadata even if an approved ALTER leaves the parent identity intact', async () => {
    const db = await fixture();
    try {
      db.native().run('CREATE TABLE parent(id INTEGER PRIMARY KEY,label TEXT)');
      const plan = await db.plan('child',related), parent = await db.reference('parent');
      await db.session({database:'main',table:'parent',write:true},async session => {
        await session.execute({kind:'column',name:'extra',type:'TEXT'});
      },signal);
      const current = await db.reference('parent');
      expect(current.identity).toBe(parent.identity);
      expect(current.revision).not.toBe(parent.revision);
      await expect(db.create({...plan,parents:[{...parent,definition:current.definition}]},signal)).rejects.toThrow(/父表已变化/);
      expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='child'")).toEqual([]);
    } finally { await db.close(); }
  });

  it('rejects an empty replacement parent even when SQLite reuses its root page and exact DDL', async () => {
    const db = await fixture();
    try {
      const ddl = (await db.plan('parent')).sql;
      const page = () => db.native().exec("SELECT rootpage FROM main.sqlite_schema WHERE name='parent'")[0].values[0][0];
      const inspect = async () => {
        let identity = '';
        await db.session({database:'main',table:'parent',write:false},async session => {
          identity = (await session.inspect()).identity;
        },signal);
        return identity;
      };
      const old = await db.createParent('parent');
      const originalPage = page(), originalSession = await inspect();
      const plan = await db.plan('planned',related);
      await expect(db.create({...plan,parents:[{kind:'created',...await db.proof('parent')}]},signal)).rejects.toThrow(/父表/);
      expect((await db.adapter.executeQuery('/* replace */ DROP TABLE parent; ' + ddl)).hasError).toBe(false);
      expect(page()).toBe(originalPage);
      expect(await inspect()).toBe(originalSession);
      await expect(db.create({...plan,parents:[old]},signal)).rejects.toThrow(/父表已变化/);
      expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='planned'")).toEqual([]);
      expect(await db.proof('parent')).toEqual({table:'parent',definition:old.definition,identity:originalSession});
      expect(await db.plan('planned',plan.definition)).toEqual(plan);
      expect((await db.adapter.executeQuery('DROP TABLE parent')).hasError).toBe(false);
      const fresh = await db.createParent('parent');
      expect(fresh.identity).not.toBe(old.identity);
      await expect(db.create({...plan,parents:[old]},signal)).rejects.toThrow(/父表/);
      expect(await db.create({...plan,parents:[fresh]},signal)).toMatchObject({kind:'created'});
    } finally { await db.close(); }
  });

  it('refuses a populated parent even with valid proof and keeps all original rows', async () => {
    const db = await fixture();
    try {
      const parent = await db.createParent('parent');
      const plan = await db.plan('planned',related);
      // The contents check is independent of adapter-level SQL invalidation.
      db.native().run('INSERT INTO parent(id) VALUES(50)');
      await expect(db.create({...plan,parents:[parent]},signal)).rejects.toThrow(/父表.*空/);
      expect(db.native().exec('SELECT id FROM parent')[0].values).toEqual([[50]]);
      expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='planned'")).toEqual([]);
    } finally { await db.close(); }
  });

  it('expires creation receipts on reconnect without changing persistent table or missing-plan identity', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-receipt-'));
    const file = join(dir, 'db.sqlite');
    const db = await fixture(file);
    try {
      const parent = await db.createParent('parent');
      const observed = await db.proof('parent'), existing = await db.reference('parent');
      const plan = await db.plan('planned',related);
      await db.close();
      await db.adapter.connect();
      expect(await db.proof('parent')).toEqual(observed);
      expect(await db.plan('planned',related)).toEqual(plan);
      await expect(db.create({...plan,parents:[parent]},signal)).rejects.toThrow(/父表已变化/);
      await expect(db.create({...plan,parents:[existing]},signal)).rejects.toThrow(/父表已变化/);
      const other = await fixture(file);
      try {
        const ref = await other.reference('parent');
        expect(ref.identity).toBe(existing.identity);
        expect(ref.revision).not.toBe(existing.revision);
        await expect(db.create({...plan,parents:[ref]},signal)).rejects.toThrow(/父表已变化/);
      } finally { await other.close(); }
      const readonly = await fixture(file,true);
      try { await expect(readonly.reference('parent')).rejects.toThrow(/只读/); }
      finally { await readonly.close(); }
    } finally { await db.close(); await unlink(file); await rmdir(dir); }
  });

  it('invalidates creation receipts on unreviewed SQL even if the table ends up empty', async () => {
    const db = await fixture();
    try {
      const parent = await db.createParent('parent');
      const plan = await db.plan('planned',related);
      const result = await db.adapter.executeQuery('INSERT INTO parent(id) VALUES(50) RETURNING id; DELETE FROM parent');
      expect(result.hasError).toBe(false);
      expect(db.native().exec('SELECT count(*) FROM parent')[0].values).toEqual([[0]]);
      await expect(db.create({...plan,parents:[parent]},signal)).rejects.toThrow(/父表/);
    } finally { await db.close(); }
  });

  it('keeps a parent proof and missing plans through approved sibling creation, ALTER and ordinary reads', async () => {
    const db = await fixture();
    try {
      const plan = await db.plan('child',related);
      const parent = await db.createParent('parent');
      await db.create(await db.plan('sibling'),signal);
      await db.session({database:'main',table:'sibling',write:true}, async session => {
        await session.execute({kind:'column',name:'note',type:'TEXT'});
      },signal);
      expect((await db.adapter.executeQuery('SELECT id FROM parent')).hasError).toBe(false);
      expect((await db.proof('parent')).identity).not.toBe(parent.identity);
      expect(await db.plan('child',related)).toEqual(plan);
      expect(await db.create({...plan,parents:[parent]},signal)).toMatchObject({kind:'created'});
    } finally { await db.close(); }
  });

  it('preserves declared foreign keys, verifies the parent at creation and enforces the actions', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE parent(tenant INTEGER NOT NULL,code TEXT NOT NULL,alias TEXT,
          PRIMARY KEY(code,tenant),UNIQUE(alias));
        CREATE TABLE child(
          id INTEGER PRIMARY KEY,tenant INTEGER,code TEXT,
          alias TEXT CONSTRAINT [fk_alias] REFERENCES parent(alias) ON UPDATE RESTRICT ON DELETE SET NULL,
          ancestor INTEGER REFERENCES child(id) ON DELETE SET NULL,
          CONSTRAINT "fk_pair" FOREIGN KEY(code,tenant) REFERENCES parent(code,tenant)
            ON DELETE CASCADE ON UPDATE CASCADE);
        INSERT INTO parent VALUES(1,'p','a');
        INSERT INTO child VALUES(1,1,'p','a',NULL)`);
      const parent = await src.source('parent'), child = await src.source('child');
      if (parent.kind !== 'source' || child.kind !== 'source') throw Error('Missing source');
      expect(parent.definition.foreignKeys).toEqual([]);
      expect(child.definition.foreignKeys).toEqual([
        {name:'fk_alias',columns:['alias'],table:'parent',references:['alias'],onDelete:'SET NULL',onUpdate:'RESTRICT'},
        {name:null,columns:['ancestor'],table:'child',references:['id'],onDelete:'SET NULL',onUpdate:'NO ACTION'},
        {name:'fk_pair',columns:['code','tenant'],table:'parent',references:['code','tenant'],onDelete:'CASCADE',onUpdate:'CASCADE'},
      ]);
      const plan = await dst.plan('child',child.definition);
      expect(plan.sql).toContain('CONSTRAINT "fk_pair" FOREIGN KEY ("code", "tenant") REFERENCES "parent" ("code", "tenant") ON DELETE CASCADE ON UPDATE CASCADE');
      const made = await dst.create(await dst.plan('parent',parent.definition),signal);
      if (made.kind !== 'created') throw Error('Missing parent');
      const parents = [{kind:'created' as const,table:'parent',identity:made.identity,definition:made.definition}];
      await expect(dst.create(plan,signal)).rejects.toThrow();
      expect(await dst.create({...plan,parents},signal)).toMatchObject({kind:'created',rows:0,definition:child.definition});
      expect(dst.native().exec('SELECT * FROM child')).toEqual([]);
      expect(() => dst.native().run("INSERT INTO child(id,tenant,code) VALUES(1,1,'p')")).toThrow(/FOREIGN KEY/);
      dst.native().run(`INSERT INTO parent VALUES(1,'p','a');
        INSERT INTO child VALUES(1,1,'p','a',NULL),(2,NULL,NULL,'a',1);
        UPDATE parent SET tenant=2`);
      expect(dst.native().exec('SELECT tenant FROM child WHERE id=1')[0].values).toEqual([[2]]);
      expect(() => dst.native().run("UPDATE parent SET alias='b'")).toThrow(/FOREIGN KEY/);
      dst.native().run('DELETE FROM parent');
      expect(dst.native().exec('SELECT id,alias,ancestor FROM child')[0].values).toEqual([[2,null,null]]);
      expect(src.native().exec('SELECT id,tenant FROM child')[0].values).toEqual([[1,1]]);
    } finally { await src.close(); await dst.close(); }
  });

  it('checks a self reference against an independent unique index and preserves SET DEFAULT', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE tree(code TEXT NOT NULL,
          parent TEXT DEFAULT 'root' REFERENCES tree(code) ON UPDATE NO ACTION ON DELETE SET DEFAULT);
        CREATE UNIQUE INDEX by_code ON tree(code)`);
      const {definition} = await src.proof('tree');
      const plan = await dst.plan('tree',definition);
      expect(plan.parents).toEqual([]);
      expect(await dst.create(plan,signal)).toMatchObject({kind:'created',definition});
      dst.native().run(`INSERT INTO tree VALUES('root',NULL),('middle','root'),('leaf','middle');
        DELETE FROM tree WHERE code='middle'`);
      expect(dst.native().exec("SELECT parent FROM tree WHERE code='leaf'")[0].values).toEqual([['root']]);
      expect(() => dst.native().run("INSERT INTO tree VALUES('bad','missing')")).toThrow(/FOREIGN KEY/);
    } finally { await src.close(); await dst.close(); }
  });

  it('requires one proof per external parent in first-use order and rechecks identities and definitions', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      const tables = 'CREATE TABLE z(id INTEGER PRIMARY KEY); CREATE TABLE a(id INTEGER PRIMARY KEY)';
      src.native().run(tables + '; CREATE TABLE links(x INTEGER REFERENCES z(id),y INTEGER REFERENCES a(id),z INTEGER REFERENCES z(id))');
      const {definition} = await src.proof('links');
      const plan = await dst.plan('links',definition);
      const remote = [await src.reference('z'),await src.reference('a')];
      await expect(dst.create({...plan,parents:remote},signal)).rejects.toThrow();
      const createParents = async () => [await dst.createParent('z',remote[0].definition),await dst.createParent('a',remote[1].definition)];
      const [z,a] = await createParents();
      const stable = (await dst.proof('z')).identity;
      const {parents:_,...omitted} = plan;
      const staged = vi.spyOn(dst.native(),'export');
      try {
        await expect(dst.create(omitted as CreateRequest,signal)).rejects.toThrow();
        for (const parents of [[a,z],[z],[z,a,z],remote,[z,{...a,identity:'0'.repeat(64)}]]) {
          await expect(dst.create({...plan,parents},signal)).rejects.toThrow();
        }
        dst.native().run('INSERT INTO z VALUES(8); ALTER TABLE z ADD COLUMN label TEXT');
        expect((await dst.proof('z')).identity).toBe(stable);
        await expect(dst.create({...plan,parents:[z,a]},signal)).rejects.toThrow(/父表已变化/);
        expect(staged).not.toHaveBeenCalled();
      } finally { staged.mockRestore(); }
      expect(dst.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='links'")).toEqual([]);
      expect(dst.native().exec('SELECT id FROM z')[0].values).toEqual([[8]]);
      expect((await dst.adapter.executeQuery('DROP TABLE z; DROP TABLE a')).hasError).toBe(false);
      expect(await dst.create({...plan,parents:await createParents()},signal)).toMatchObject({kind:'created'});
    } finally { await src.close(); await dst.close(); }
  });

  it('rejects unknown or incompatible parent keys, implicit references, custom matching and deferred actions', async () => {
    const db = await fixture();
    try {
      db.native().run('CREATE TABLE parent(id INTEGER PRIMARY KEY,x TEXT,y TEXT,z TEXT,UNIQUE(x,y))');
      for (const [i,body] of [
        'v INTEGER REFERENCES parent', 'v INTEGER REFERENCES parent(missing)',
        'v TEXT REFERENCES parent(id)', 'v TEXT REFERENCES parent(z)', 'v TEXT REFERENCES parent(x)',
        'v TEXT,w TEXT,FOREIGN KEY(v,w) REFERENCES parent(y,x)',
        'v INTEGER REFERENCES parent(id) MATCH FULL', 'v INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED',
        'v INTEGER REFERENCES parent(id) NOT DEFERRABLE', 'v INTEGER REFERENCES parent(id) ON INSERT CASCADE',
        'v INTEGER REFERENCES parent(id) ON DELETE SET NULL ON DELETE RESTRICT',
        'v INTEGER, CONSTRAINT "unsafe name" FOREIGN KEY(v) REFERENCES parent(id)',
      ].entries()) {
        const name = 'bad_fk_' + i;
        db.native().run('CREATE TABLE ' + name + '(' + body + ')');
        await expect(db.source(name),body).rejects.toThrow();
      }
      db.native().run('CREATE TABLE cycle1(id INTEGER PRIMARY KEY,k INTEGER REFERENCES cycle2(id));' +
        'CREATE TABLE cycle2(id INTEGER PRIMARY KEY,k INTEGER REFERENCES cycle1(id))');
      expect((await db.proof('cycle1')).definition.foreignKeys[0].table).toBe('cycle2');
    } finally { await db.close(); }
  });

  it('rejects disagreements with the foreign key catalog and never publishes a changed action', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE p(id INTEGER PRIMARY KEY);
        CREATE TABLE t(k INTEGER REFERENCES p(id) ON DELETE CASCADE);
        CREATE TABLE different(k INTEGER REFERENCES p(id) ON DELETE RESTRICT)`);
      const native = src.native(), read = native.prepare.bind(native);
      const mismatch = vi.spyOn(native,'prepare').mockImplementation((sql,params) =>
        read(sql === 'PRAGMA main.foreign_key_list("t")' ? 'PRAGMA main.foreign_key_list("different")' : sql,params));
      try { await expect(src.source('t')).rejects.toThrow(); }
      finally { mismatch.mockRestore(); }
      const {definition} = await src.proof('t');
      dst.native().run('CREATE TABLE untouched(id INTEGER PRIMARY KEY); INSERT INTO untouched VALUES(5)');
      const parent = await dst.createParent('p',(await src.proof('p')).definition);
      const plan = {...await dst.plan('t',definition),parents:[parent]};
      const original = dst.native();
      const proto = Object.getPrototypeOf(original) as import('sql.js').Database;
      const prepare = proto.prepare;
      const inject = vi.spyOn(proto,'prepare').mockImplementation(function(this: typeof original, sql, params) {
        if (this !== original && sql === plan.sql) sql = sql.replace('ON DELETE CASCADE','ON DELETE SET NULL');
        return prepare.call(this,sql,params);
      });
      try { await expect(dst.create(plan,signal)).rejects.toThrow(/结构或行数/); }
      finally { inject.mockRestore(); }
      expect(dst.native()).toBe(original);
      expect(original.exec("SELECT 1 FROM main.sqlite_schema WHERE name='t'")).toEqual([]);
      expect(original.exec('SELECT id FROM untouched')[0].values).toEqual([[5]]);
      expect(await dst.create(plan,signal)).toMatchObject({kind:'created',definition});
    } finally { await src.close(); await dst.close(); }
  });

  it('preserves decoded literals, ordered UNIQUE declarations and independent indexes without widening ALTER', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE goods(
        id INTEGER PRIMARY KEY, code TEXT CONSTRAINT "uq_code" UNIQUE NOT NULL, sku TEXT UNIQUE,
        region TEXT DEFAULT '汉字, ''UNIQUE'' (x)' NOT NULL, label TEXT DEFAULT '',
        units INTEGER NOT NULL DEFAULT -7, price NUMERIC DEFAULT 0.0400, rate REAL DEFAULT -0.5, note TEXT,
        UNIQUE (label,region), CONSTRAINT [uq_units] UNIQUE (note,units)
      );
      CREATE INDEX a_regular ON goods(region,id);
      CREATE UNIQUE INDEX Z_price ON goods(price,note);
      INSERT INTO goods(code,sku,note) VALUES ('A','sku-1','example')`);
      const source = await src.source('goods');
      if (source.kind !== 'source') throw Error('Missing source');
      const { definition } = source;
      expect(definition.columns.map(c => c.defaultValue)).toEqual([
        null, null, null, {kind:'text',value:"汉字, 'UNIQUE' (x)"}, {kind:'text',value:''},
        {kind:'number',value:'-7'}, {kind:'number',value:'0.0400'}, {kind:'number',value:'-0.5'}, null,
      ]);
      expect(definition.uniqueConstraints).toEqual([
        {name:'uq_code',columns:['code']}, {name:null,columns:['sku']},
        {name:null,columns:['label','region']}, {name:'uq_units',columns:['note','units']},
      ]);
      expect(definition.indexes).toEqual([
        {name:'Z_price',columns:['price','note'],unique:true},
        {name:'a_regular',columns:['region','id'],unique:false},
      ]);
      expect(JSON.stringify(definition)).not.toContain('sqlite_autoindex');
      await src.session({ database: 'main', table: 'goods', write: false }, async s => {
        const snapshot = await s.inspect();
        expect(snapshot.addableIndexes).toEqual(['a_regular']);
        expect(snapshot.addableColumns).not.toContain('note');
      }, signal);
      const plan = await dst.plan('products', definition);
      expect(plan.sql).toContain(`"region" TEXT NOT NULL DEFAULT '汉字, ''UNIQUE'' (x)'`);
      expect(plan.sql).toContain('CONSTRAINT "uq_code" UNIQUE ("code")');
      expect(plan.indexSql).toEqual([
        'CREATE UNIQUE INDEX main."Z_price" ON "products" ("price", "note")',
        'CREATE INDEX main."a_regular" ON "products" ("region", "id")',
      ]);
      expect(await dst.create(plan,signal)).toMatchObject({kind:'created',rows:0,definition});
      expect(dst.native().exec('SELECT * FROM products')).toEqual([]);
      const origins = dst.native().exec(`SELECT origin,[unique],count(*) FROM pragma_index_list('products')
        GROUP BY origin,[unique] ORDER BY origin,[unique]`)[0].values;
      expect(origins).toEqual([['c',0,1],['c',1,1],['u',1,4]]);
      dst.native().run("INSERT INTO products(code,sku,note) VALUES ('A','sku-1','example')");
      const expected = [[1,'A','sku-1',"汉字, 'UNIQUE' (x)",'',-7,0.04,-0.5,'example']];
      expect(dst.native().exec('SELECT * FROM products')[0].values).toEqual(expected);
      expect(src.native().exec('SELECT * FROM goods')[0].values).toEqual(expected);
      for (const [code,sku,label,units,price,note] of [
        ['A','sku-2','x',5,3,'other'], ['B','sku-1','x',5,3,'other'],
        ['B','sku-2','',5,3,'other'], ['B','sku-2','x',-7,3,'example'], ['B','sku-2','x',5,0.04,'example'],
      ]) {
        expect(() => dst.native().run('INSERT INTO products(code,sku,label,units,price,note) VALUES (?,?,?,?,?,?)',
          [code,sku,label,units,price,note])).toThrow(/UNIQUE/);
      }
    } finally { await src.close(); await dst.close(); }
  });

  it('keeps UTC clock tokens distinct from quoted text and verifies the stored default after creation',async()=>{
    const src=await fixture(), dst=await fixture();
    try {
      src.native().run("CREATE TABLE dates(id INTEGER PRIMARY KEY, d DATE DEFAULT CURRENT_DATE,"+
        "t TIME DEFAULT current_time, stamp DATETIME DEFAULT (CURRENT_TIMESTAMP),"+
        "literal TEXT DEFAULT 'CURRENT_TIMESTAMP', recorded TEXT NOT NULL DEFAULT CURRENT_TIMESTAMP)");
      const {definition}=await src.proof('dates');
      expect(definition.columns.map(c=>c.defaultValue)).toEqual([null,
        {kind:'clock',value:'CURRENT_DATE',precision:null},{kind:'clock',value:'CURRENT_TIME',precision:null},
        {kind:'clock',value:'CURRENT_TIMESTAMP',precision:null},{kind:'text',value:'CURRENT_TIMESTAMP'},
        {kind:'clock',value:'CURRENT_TIMESTAMP',precision:null}]);
      const plan=await dst.plan('copy',definition);
      expect(plan.sql).toContain("DEFAULT 'CURRENT_TIMESTAMP'");
      expect((await dst.create(plan,signal)).kind).toBe('created');
      dst.native().run('INSERT INTO copy(id) VALUES(1)');
      expect(dst.native().exec("SELECT d||' '||t=stamp,stamp=recorded,literal,typeof(stamp) FROM copy")[0].values)
        .toEqual([[1,1,'CURRENT_TIMESTAMP','text']]);
    } finally {await src.close();await dst.close();}
  });

  it('rejects defaults, constraint names and conflict policies that cannot be reconstructed exactly', async () => {
    const db = await fixture();
    try {
      for (const [i,ddl] of [
        'n NUMERIC DEFAULT +1', 'n REAL DEFAULT 1e-1', 'n INTEGER DEFAULT 01', "v TEXT DEFAULT (datetime('now'))",
        'n INTEGER DEFAULT (1)', 'n INTEGER DEFAULT (1+2)', "n INTEGER DEFAULT '1'", 'v TEXT DEFAULT 2',
        "v TEXT DEFAULT ('plain')", "v TEXT DEFAULT 'first\nsecond'", "b BLOB DEFAULT 'blob'",
        'v TEXT UNIQUE ON CONFLICT IGNORE', 'v TEXT, CONSTRAINT uq UNIQUE(v) ON CONFLICT REPLACE',
        'v TEXT, UNIQUE (v DESC)', 'v TEXT, UNIQUE(v COLLATE NOCASE)', 'v TEXT UNIQUE, UNIQUE(v)',
        'v TEXT CONSTRAINT nn NOT NULL', 'v TEXT, CONSTRAINT "unsafe name" UNIQUE(v)',
        "v TEXT DEFAULT 'CHECK' CHECK (length(v)>0)",
      ].entries()) {
        const table = 'bad_literal' + i;
        db.native().run('CREATE TABLE ' + table + '(' + ddl + ')');
        await expect(db.source(table),ddl).rejects.toThrow();
      }
    } finally { await db.close(); }
  });

  it('rejects lossy catalog text without rejecting a genuine replacement character', async () => {
    const db = await fixture();
    try {
      const prefix = '0123456789012345678901234567890123456789';
      db.native().run(`CREATE TABLE bad(a TEXT DEFAULT '${prefix}Q');
        PRAGMA writable_schema=ON;
        UPDATE sqlite_schema SET sql=replace(sql,'Q',CAST(X'80' AS TEXT)) WHERE name='bad';
        PRAGMA writable_schema=RESET;`);
      const before = db.native().exec("SELECT hex(sql) FROM sqlite_schema WHERE name='bad'")[0].values;
      expect(before[0][0]).toContain('802729');
      await expect(db.source('bad')).rejects.toThrow();
      expect(db.native().exec("SELECT hex(sql) FROM sqlite_schema WHERE name='bad'")[0].values).toEqual(before);
      db.native().run(`CREATE TABLE good(a TEXT DEFAULT '${prefix}\uFFFD')`);
      const good = await db.source('good');
      if (good.kind !== 'source') throw Error('Missing source');
      expect(good.definition.columns[0].defaultValue).toEqual({kind:'text',value:prefix+'\uFFFD'});
    } finally { await db.close(); }
  });

  it('preserves the row selected by a targetless UPSERT while retaining regular index slots', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE t(a TEXT,b TEXT,payload TEXT);
        CREATE INDEX e_regular ON t(b,payload);
        CREATE UNIQUE INDEX d_unique ON t(a);
        CREATE INDEX c_regular ON t(payload);
        CREATE UNIQUE INDEX b_unique ON t(b);
        CREATE INDEX a_regular ON t(a,payload)`);
      const source = await src.source('t');
      if (source.kind !== 'source') throw Error('Missing source');
      expect(source.definition.indexes.map(i => i.name)).toEqual([
        'a_regular','d_unique','c_regular','b_unique','e_regular',
      ]);
      const plan = await dst.plan('t',source.definition);
      await dst.create(plan,signal);
      for (const db of [src,dst]) {
        db.native().run(`INSERT INTO t VALUES ('A','X','one'),('B','Y','two');
          INSERT INTO t VALUES ('A','Y','changed') ON CONFLICT DO UPDATE SET payload=excluded.payload`);
        expect(db.native().exec('SELECT a,payload FROM t ORDER BY a')[0].values).toEqual([['A','one'],['B','changed']]);
      }
    } finally { await src.close(); await dst.close(); }
  });

  it('refuses a physical primary index after UNIQUE, but permits a rowid alias there', async () => {
    const db = await fixture();
    try {
      db.native().run(`CREATE TABLE ambiguous(a TEXT UNIQUE,b TEXT PRIMARY KEY,payload TEXT);
        CREATE TABLE detail(tenant INTEGER NOT NULL,seq INTEGER NOT NULL,value TEXT CONSTRAINT uq_value UNIQUE,
          UNIQUE(value,seq),PRIMARY KEY(seq,tenant),CONSTRAINT uq_pair UNIQUE(tenant,value));
        CREATE TABLE alias(a TEXT UNIQUE,b INTEGER PRIMARY KEY,payload TEXT)`);
      await expect(db.source('ambiguous')).rejects.toThrow();
      await expect(db.source('detail')).rejects.toThrow();
      const source = await db.source('alias');
      if (source.kind !== 'source') throw Error('Missing source');
      await expect(db.create(await db.plan('ok',source.definition),signal)).resolves.toMatchObject({kind:'created'});
    } finally { await db.close(); }
  });

  it('rolls back when the target contains the right unique indexes in the wrong order', async () => {
    const db = await fixture();
    try {
      const plan = await db.plan('target',{...indexed,indexes:indexed.indexes.map(i=>({...i,unique:true}))});
      const original = db.native();
      const proto = Object.getPrototypeOf(original) as import('sql.js').Database;
      const prepare = proto.prepare;
      const inject = vi.spyOn(proto,'prepare').mockImplementation(function(this: typeof original, sql, params) {
        const position = plan.indexSql.indexOf(sql);
        return prepare.call(this, this !== original && position >= 0 ? plan.indexSql[1-position] : sql, params);
      });
      try { await expect(db.create(plan,signal)).rejects.toThrow(); }
      finally { inject.mockRestore(); }
      expect(db.native()).toBe(original);
      expect(original.exec("SELECT 1 FROM main.sqlite_schema WHERE name='target'")).toEqual([]);
      expect(await db.create(plan,signal)).toMatchObject({kind:'created'});
    } finally { await db.close(); }
  });

  it('separates composite PK order from declaration order and binds defaults and unique names to the preview', async () => {
    const db = await fixture();
    try {
      db.native().run(`CREATE TABLE detail(
        tenant INTEGER NOT NULL, seq INTEGER NOT NULL DEFAULT 9223372036854775807,
        value TEXT DEFAULT '''', PRIMARY KEY (seq,tenant), CONSTRAINT uq_value UNIQUE (value),
        UNIQUE (value,seq), CONSTRAINT uq_pair UNIQUE (tenant,value)
      )`);
      const src = await db.source('detail');
      if (src.kind !== 'source') throw Error('Missing source');
      const {definition} = src;
      expect(definition.primaryKey).toEqual(['seq','tenant']);
      expect(definition.columns.map(c => c.defaultValue)).toEqual([
        null, {kind:'number',value:'9223372036854775807'}, {kind:'text',value:"'"},
      ]);
      expect(definition.uniqueConstraints).toEqual([
        {name:'uq_value',columns:['value']}, {name:null,columns:['value','seq']}, {name:'uq_pair',columns:['tenant','value']},
      ]);
      expect(definition.indexes).toEqual([]);
      const plan = await db.plan('target',definition);
      const renamed = structuredClone(definition), changed = structuredClone(definition);
      renamed.uniqueConstraints[0].name = 'renamed';
      changed.columns[2].defaultValue = {kind:'text',value:''};
      for (const altered of [renamed,changed]) {
        const next = await db.plan('target',altered);
        expect(next.expected).not.toBe(plan.expected);
        await expect(db.create({...next,expected:plan.expected},signal)).rejects.toThrow();
      }
      expect(await db.create(plan,signal)).toMatchObject({kind:'created',rows:0,definition});
      db.native().run('INSERT INTO target(tenant) VALUES (8)');
      expect(db.native().exec('SELECT CAST(seq AS TEXT),value FROM target')[0].values).toEqual([['9223372036854775807',"'"]]);
    } finally { await db.close(); }
  });

  it('copies only empty tables and ordered non-unique indexes, independently of physical primary indexes', async () => {
    const src = await fixture(), dst = await fixture();
    try {
      src.native().run(`CREATE TABLE goods(id INTEGER PRIMARY KEY,label TEXT);
        CREATE INDEX a_composite ON goods(label,id);
        CREATE INDEX Z_label ON goods(label);
        INSERT INTO goods VALUES (4,'source');
        CREATE TABLE items(tenant INTEGER NOT NULL, seq INTEGER NOT NULL, note TEXT, PRIMARY KEY(seq,tenant));
        CREATE INDEX a_note ON items(note,tenant);
        CREATE TABLE raw(code TEXT);
        CREATE INDEX ix_code ON raw(code)`);
      const source = await src.source('goods');
      if (source.kind !== 'source') throw Error('Missing source');
      expect(source.definition).toEqual(indexed);
      const plan = await dst.plan('products', source.definition);
      expect(plan.indexSql).toEqual([
        'CREATE INDEX main."Z_label" ON "products" ("label")',
        'CREATE INDEX main."a_composite" ON "products" ("label", "id")',
      ]);
      expect(await dst.create(plan, signal)).toMatchObject({ kind: 'created', rows: 0, definition: indexed });
      expect(dst.native().exec('SELECT * FROM products')).toEqual([]);
      dst.native().run("INSERT INTO products(label) VALUES ('duplicate'), ('duplicate')");
      expect(dst.native().exec('SELECT id FROM products INDEXED BY Z_label ORDER BY id')[0].values).toEqual([[1],[2]]);
      expect(src.native().exec('SELECT * FROM goods')[0].values).toEqual([[4,'source']]);
      for (const [name, keys] of [['items',['seq','tenant']],['raw',[]]] as const) {
        const actual = await src.source(name);
        if (actual.kind !== 'source') throw Error('Missing source');
        expect(actual.definition.primaryKey).toEqual(keys);
        expect(actual.definition.indexes).toHaveLength(1);
        const target = await dst.plan(name, actual.definition);
        expect(await dst.create(target,signal)).toMatchObject({ definition: actual.definition, rows: 0 });
      }
    } finally { await src.close(); await dst.close(); }
  });

  it('round-trips an integer rowid, ordered composite PK and no PK without copying rows', async () => {
    const db = await fixture();
    try {
      db.native().run(`CREATE TABLE items(id INTEGER PRIMARY KEY, label TEXT);
        INSERT INTO items VALUES (9, 'source');
        CREATE TABLE detail(tenant INTEGER NOT NULL, seq INTEGER NOT NULL, note TEXT, PRIMARY KEY(seq,tenant));
        CREATE TABLE raw(payload BLOB, rate REAL, value NUMERIC)`);
      for (const [table, keys] of [['items',['id']],['detail',['seq','tenant']],['raw',[]]] as const) {
        const source = await db.source(table);
        if (source.kind !== 'source') throw Error('Missing source');
        expect(source.definition.primaryKey).toEqual(keys);
        if (table === 'items') expect(source.definition).toEqual(simple);
        if (table === 'detail') expect(source.definition.columns.map(c => c.nullable)).toEqual([false,false,true]);
        await db.session({ database: 'main', table, write: false }, async s => {
          const snapshot = await s.inspect();
          expect(source).toMatchObject({ identity: snapshot.identity, revision: snapshot.revision });
        }, signal);
        const request = await db.plan(table + '_copy', source.definition);
        expect(request.indexSql).toEqual([]);
        expect(request.sql).toMatch(/^CREATE TABLE main\."/);
        expect(request.sql).not.toContain(';');
        expect(request.expected).toMatch(/^[a-f0-9]{64}$/);
        const created = await db.create(request, signal);
        expect(created).toEqual({ kind: 'created', definition: source.definition,
          identity: expect.stringMatching(/^[a-f0-9]{64}$/), rows: 0 });
        expect(created.identity).not.toBe((await db.source(request.table)).identity);
        expect(db.native().exec('SELECT count(*) FROM main.' + request.table)[0].values).toEqual([[0]]);
        await expect(db.create(request, signal)).rejects.toThrow();
      }
      db.native().run("INSERT INTO items_copy(label) VALUES ('new')");
      expect(db.native().exec('SELECT id,label FROM items_copy')[0].values).toEqual([[1,'new']]);
      expect(db.native().exec('SELECT * FROM items')[0].values).toEqual([[9,'source']]);
    } finally { await db.close(); }
  });

  it('rejects options, constraints and related objects that a plain CREATE cannot retain', async () => {
    const db = await fixture();
    try {
      for (const [i, ddl] of [
        '(id INTEGER PRIMARY KEY AUTOINCREMENT)', '(v TEXT DEFAULT NULL)', '(v TEXT UNIQUE ON CONFLICT FAIL)',
        '(v INTEGER CHECK(v>0))', '(v TEXT COLLATE NOCASE)', '(v TEXT NOT NULL ON CONFLICT IGNORE)',
        '(id INTEGER PRIMARY KEY DESC)', '(v INTEGER REFERENCES parent(id))',
        '(v INTEGER, calc INTEGER AS (v+1))', '(id INTEGER PRIMARY KEY) WITHOUT ROWID',
        '(v TEXT) STRICT', '(v VARCHAR(8))', '(v TEXT, constraint pk PRIMARY KEY(v))',
      ].entries()) {
        db.native().run('CREATE TABLE bad' + i + ddl);
        await expect(db.source('bad' + i)).rejects.toThrow();
      }
      db.native().run(`CREATE TABLE a(v TEXT); CREATE INDEX spare ON a(v);
        CREATE TABLE b(v TEXT); CREATE TRIGGER hook AFTER INSERT ON b BEGIN SELECT 1; END;
        CREATE VIEW c AS SELECT * FROM b`);
      for (const name of ['b','c','missing']) await expect(db.source(name)).rejects.toThrow();
      for (const name of ['A','B','C','Spare','Hook']) await expect(db.plan(name)).rejects.toThrow();
    } finally { await db.close(); }
  });

  it('rejects the whole source when even one index has semantics the generator cannot preserve', async () => {
    const db = await fixture();
    try {
      db.native().run('CREATE TABLE detail(id INTEGER PRIMARY KEY, code TEXT); CREATE INDEX valid ON detail(id,code)');
      for (const sql of [
        'CREATE UNIQUE INDEX blocked ON detail(code) WHERE code IS NOT NULL',
        'CREATE UNIQUE INDEX blocked ON detail(lower(code))',
        'CREATE UNIQUE INDEX blocked ON detail(code COLLATE NOCASE)',
        'CREATE UNIQUE INDEX blocked ON detail(code,id DESC)',
        'CREATE INDEX blocked ON detail(code) WHERE code IS NOT NULL',
        'CREATE INDEX blocked ON detail(lower(code))',
        'CREATE INDEX blocked ON detail(code COLLATE NOCASE)',
        'CREATE INDEX blocked ON detail(code,id DESC)',
        'CREATE INDEX blocked ON detail(code,code)',
      ]) {
        db.native().run(sql);
        await expect(db.source('detail')).rejects.toThrow(/索引/);
        db.native().run('DROP INDEX blocked');
      }
      expect(await db.source('detail')).toMatchObject({ definition: {
        primaryKey: ['id'], indexes: [{ name: 'valid', columns: ['id', 'code'], unique:false }],
      } });
    } finally { await db.close(); }
  });

  it('binds each index statement and rechecks main namespace collisions before staging a copy', async () => {
    const db = await fixture();
    try {
      const original = db.native();
      const staged = vi.spyOn(original, 'export');
      try {
        const plan = await db.plan('target', indexed);
        const plain = await db.plan('target');
        const changed = await db.plan('target', { ...indexed, indexes: [
          indexed.indexes[0], { name: 'a_composite', columns: ['id','label'], unique: false },
        ] });
        expect(changed.sql).toBe(plan.sql);
        expect(changed.expected).not.toBe(plan.expected);
        expect(plain.expected).not.toBe(plan.expected);
        await expect(db.create({ ...changed, expected: plan.expected }, signal)).rejects.toThrow();
        await expect(db.create({ ...plain, expected: plan.expected }, signal)).rejects.toThrow();
        await expect(db.create({ ...plan, indexSql: plan.indexSql.slice().reverse() }, signal)).rejects.toThrow();
        original.run('CREATE TABLE owner(id INTEGER PRIMARY KEY)');
        for (const [sql, type] of [
          ['CREATE INDEX A_COMPOSITE ON owner(id)', 'INDEX'],
          ['CREATE TABLE A_COMPOSITE(v TEXT)', 'TABLE'],
          ['CREATE VIEW A_COMPOSITE AS SELECT * FROM owner', 'VIEW'],
          ['CREATE TRIGGER A_COMPOSITE AFTER INSERT ON owner BEGIN SELECT 1; END', 'TRIGGER'],
        ]) {
          original.run(sql);
          await expect(db.plan('target', indexed)).rejects.toThrow(/索引/);
          await expect(db.create(plan, signal)).rejects.toThrow(/索引/);
          original.run('DROP ' + type + ' A_COMPOSITE');
        }
        expect(staged).not.toHaveBeenCalled();
      } finally { staged.mockRestore(); }
    } finally { await db.close(); }
  });

  it('never publishes a partial table or a misordered index after the second index fails verification', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-create-index-'));
    const file = join(dir, 'test.sqlite');
    const db = await fixture(file);
    try {
      const plan = await db.plan('target', indexed);
      const before = await readFile(file);
      const original = db.native();
      const proto = Object.getPrototypeOf(original) as import('sql.js').Database;
      const prepare = proto.prepare;
      for (const failure of ['second', 'changed', 'unique']) {
        let firstApplied = false;
        const inject = vi.spyOn(proto, 'prepare').mockImplementation(function(this: typeof original, sql, params) {
          if (this !== original && sql === plan.indexSql[1]) {
            firstApplied = this.exec("SELECT count(*) FROM main.sqlite_schema WHERE name='Z_label'")[0].values[0][0] === 1;
            if (failure === 'second') throw Error('second index failed');
            if (failure === 'unique') return prepare.call(this, 'CREATE UNIQUE INDEX main.a_composite ON target(label,id)');
            return prepare.call(this, 'CREATE INDEX main.a_composite ON target(id,label)');
          }
          return prepare.call(this, sql, params);
        });
        try {
          await expect(db.create(plan, signal)).rejects.toThrow(failure === 'second' ? /second index/ : /结构或行数/);
        } finally { inject.mockRestore(); }
        expect(firstApplied).toBe(true);
        expect(db.native()).toBe(original);
        expect(await readFile(file)).toEqual(before);
        expect(await db.plan('target', indexed)).toEqual(plan);
      }
      await db.create(plan, signal);
      const fresh = await fixture(file, true);
      try {
        expect(await fresh.source('target')).toMatchObject({ definition: indexed });
        expect(fresh.native().exec('SELECT * FROM target')).toEqual([]);
      } finally { await fresh.close(); }
    } finally { await db.close(); await unlink(file); await rmdir(dir); }
  });

  it('rechecks incoming references from empty children before creating a missing parent', async () => {
    const db = await fixture();
    try {
      const definition = { ...simple, columns: [{ name: 'sku', type: 'INTEGER', nullable: true, defaultValue: null }], primaryKey: ['sku'] };
      const plan = await db.plan('parent', definition);
      db.native().run('PRAGMA foreign_keys=OFF; CREATE TABLE "child""one"(parent_id INTEGER REFERENCES PaReNt(id))');
      const spy = vi.spyOn(db.native(), 'export');
      try {
        await expect(db.plan('PARENT', definition)).rejects.toThrow(/外键/);
        await expect(db.plan('parent', simple)).rejects.toThrow(/外键/);
        await expect(db.create(plan, signal)).rejects.toThrow(/外键/);
        expect(spy).not.toHaveBeenCalled();
      } finally { spy.mockRestore(); }
      expect(db.native().exec("SELECT name FROM main.sqlite_schema WHERE type='table'")[0].values).toEqual([['child"one']]);
      expect(db.native().exec('SELECT count(*) FROM "child""one"')[0].values).toEqual([[0]]);
      await db.create(await db.plan('unrelated'), signal);
      db.native().run('DROP TABLE "child""one"');
      await db.create(plan, signal);
    } finally { await db.close(); }
  });

  it.each(['CREATE VIRTUAL TABLE docs USING fts3(body)', 'CREATE TABLE pragma_foreign_key_list(dummy TEXT)'])(
    'refuses both probe and write when foreign key inspection is unverifiable: %s', async setup => {
      const db = await fixture();
      try {
        const plan = await db.plan('target');
        db.native().run(setup);
        await expect(db.plan('target')).rejects.toThrow(/外键/);
        await expect(db.create(plan, signal)).rejects.toThrow(/外键/);
        expect(db.native().exec("SELECT 1 FROM main.sqlite_schema WHERE name='target'")).toEqual([]);
      } finally { await db.close(); }
    });

  it('binds SQL, definition, namespace and session without exporting a preview or rejected plan', async () => {
    const db = await fixture(), other = await fixture();
    try {
      const spy = vi.spyOn(db.native(), 'export');
      const request = await db.plan('target');
      expect((await other.plan('target')).expected).not.toEqual(request.expected);
      await expect(other.create(request, signal)).rejects.toThrow();
      const renamed = await db.plan('renamed');
      const different = await db.plan('target', { ...simple, primaryKey: [] });
      await expect(db.create({ ...different, expected: request.expected }, signal)).rejects.toThrow();
      for (const change of [
        { expected: renamed.expected }, { sql: request.sql + '; DROP TABLE source' }, { definition: { ...simple, primaryKey: [] } },
        { database: 'outside' }, { schema: 'temp' }, { table: 'sqlite_forbidden' }, { raw: request.sql },
      ]) await expect(db.create({ ...request, ...change } as CreateRequest, signal)).rejects.toThrow();
      const stop = new AbortController();
      stop.abort();
      await expect(db.create(request, stop.signal)).rejects.toThrow();
      db.native().run('BEGIN; CREATE TABLE pending(v TEXT)');
      await expect(db.create(request, signal)).rejects.toThrow();
      db.native().run('ROLLBACK; CREATE TEMP TABLE target(v TEXT)');
      await expect(db.create(request, signal)).rejects.toThrow();
      db.native().run('DROP TABLE temp.target; CREATE TABLE TARGET(id INTEGER)');
      await expect(db.create(request, signal)).rejects.toThrow();
      expect(spy).not.toHaveBeenCalled();
    } finally { await db.close(); await other.close(); }
  });

  it('discards a staged CREATE on a failed empty-table check and reports a post-publication failure', async () => {
    const db = await fixture();
    try {
      const plan = await db.plan('target');
      const original = db.native();
      const proto = Object.getPrototypeOf(original) as import('sql.js').Database;
      const exec = proto.exec;
      const inject = vi.spyOn(proto, 'exec').mockImplementation(function(this: typeof original, sql: string) {
        if (this !== original && /SELECT count\(\*\) FROM main\."target"/i.test(sql)) {
          this.run('INSERT INTO main.target VALUES (1,NULL)');
        }
        return exec.call(this, sql);
      });
      try { await expect(db.create(plan, signal)).rejects.toThrow(/行数/); }
      finally { inject.mockRestore(); }
      expect(await db.plan('target')).toEqual(plan);
      const close = original.close.bind(original);
      const after = vi.spyOn(original, 'close').mockImplementationOnce(() => {
        close();
        throw Error('post-commit failure');
      });
      try { await expect(db.create(plan, signal)).rejects.toThrow(/^提交结果未知/); }
      finally { after.mockRestore(); }
      expect(await db.source('target')).toMatchObject({ definition: simple });
    } finally { await db.close(); }
  });

  it('retains sibling plans across atomic saves, blocks a stale adapter and protects a failed commit', async () => {
    const dir = await mkdtemp(join(tmpdir(), 'connbase-create-'));
    const file = join(dir, 'db.sqlite');
    const db = await fixture(file);
    try {
      const a = await db.plan('first'), b = await db.plan('second');
      const stale = await fixture(file);
      try {
        const plan = await stale.plan('stale');
        await db.create(a, signal);
        await expect(stale.create(plan, signal)).rejects.toThrow();
      } finally { await stale.close(); }
      expect(await db.plan('second')).toEqual(b);
      const before = await readFile(file);
      const save = vi.spyOn(db.adapter as unknown as { saveToDisk: () => void }, 'saveToDisk')
        .mockImplementationOnce(() => { throw Error('simulated failed save'); });
      try { await expect(db.create(b, signal)).rejects.toThrow(); }
      finally { save.mockRestore(); }
      expect(await readFile(file)).toEqual(before);
      expect(await db.plan('second')).toEqual(b);
      await db.create(b, signal);
      const fresh = await fixture(file, true);
      try {
        for (const name of ['first','second']) expect(await fresh.source(name)).toMatchObject({ definition: simple });
        await expect(fresh.create(await db.plan('third'), signal)).rejects.toThrow();
        await expect(fresh.source('third')).rejects.toThrow();
      } finally { await fresh.close(); }
    } finally { await db.close(); await unlink(file); await rmdir(dir); }
  });
});
