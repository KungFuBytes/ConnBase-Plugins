import { mkdtemp, readFile, rmdir, unlink } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import type { ConnectionConfig } from '../../sdk/driver';
import type { SqlSchemaSession } from '../../drivers/schemaSession';
import type { CreateDefinition, CreateRequest, SqlSchemaCreate } from '../../drivers/schemaCreate';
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
], primaryKey: ['id'], uniqueConstraints: [], indexes: [] };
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
  async function plan(table: string, definition = simple) {
    const target = { database: 'main', table, definition };
    const result = await create({ action: 'probe', ...target }, signal);
    if (result.kind !== 'missing') throw Error('Missing probe result');
    return { action: 'create' as const, ...target, expected: result.identity, sql: result.sql, indexSql: result.indexSql };
  }
  return { adapter, native, source, plan, session, create, close: () => adapter.disconnect() };
}

describe('SQLite missing table deployment', () => {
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

  it('rejects defaults, constraint names and conflict policies that cannot be reconstructed exactly', async () => {
    const db = await fixture();
    try {
      for (const [i,ddl] of [
        'n NUMERIC DEFAULT +1', 'n REAL DEFAULT 1e-1', 'n INTEGER DEFAULT 01', 'v TEXT DEFAULT CURRENT_TIMESTAMP',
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
          identity: (await db.source(request.table)).identity, rows: 0 });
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
