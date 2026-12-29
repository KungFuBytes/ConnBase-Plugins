import {expect,it} from 'vitest';
import {createRequest,createStatements} from '../drivers/schemaCreate';

const target={database:'shop',table:'stock'};
const definition={columns:[{name:'sku',type:'TEXT',nullable:false,defaultValue:null},{name:'store',type:'INTEGER',nullable:false,defaultValue:null}],
  primaryKey:['store','sku'],indexes:[],uniqueConstraints:[],foreignKeys:[]};
const expected='a'.repeat(64);
const sql='CREATE TABLE main."stock" ("sku" TEXT NOT NULL, "store" INTEGER NOT NULL, PRIMARY KEY ("store", "sku"))';
const create={...target,action:'create' as const,definition,sql,indexSql:[],parents:[],expected};

it('derives a single scoped statement from the ordered definition, never from untrusted SQL',()=>{
  expect(createRequest('sqlite',create,false)).toEqual(create);
  expect(createStatements('sqlite',target,definition)).toEqual({sql,indexSql:[]});
  expect(createStatements('postgresql',{...target,schema:'audit'},definition)).toEqual({sql:sql.replace('main.', '"audit".'),indexSql:[]});
  expect(()=>createRequest('sqlite',create,true)).toThrow();
  expect(()=>createRequest('sqlite',{...create,sql:sql+'; SELECT 1'},false)).toThrow();
  expect(()=>createRequest('sqlite',{...create,expected:''},false)).toThrow();
  expect(()=>createRequest('sqlite',{...create,action:'probe'},false)).toThrow();
  expect(()=>createRequest('sqlite',{...create,action:'source'},true)).toThrow();
  expect(createRequest('sqlite',{...target,action:'source'},true)).toEqual({...target,action:'source'});
});

it('rejects incomplete or ambiguous definitions, implicit casts and arbitrary clauses',()=>{
  const [a,b]=definition.columns;
  for (const d of [
    {...definition,columns:[a,a]}, {...definition,columns:[]}, {...definition,columns:[a,{...b,name:'SKU'}]},
    {...definition,columns:[a,{...b,type:'TEXT UNIQUE'}]}, {...definition,columns:[a,{...b,nullable:0}]},
    {...definition,columns:[a,{...b,defaultValue:0}]}, {...definition,primaryKey:['sku','sku']},
    {...definition,primaryKey:['unknown']}, {...definition,mysql:{charset:'x',collation:'y'}},
  ]) expect(()=>createStatements('sqlite',target,d as typeof definition)).toThrow();
  const mysql={columns:[{name:'id',type:'int',nullable:false,defaultValue:null}],primaryKey:['id'],indexes:[],uniqueConstraints:[],foreignKeys:[],
    mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
  expect(createStatements('mysql',target,mysql).sql).toContain('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
  expect(()=>createStatements('mysql',target,{...mysql,mysql:{...mysql.mysql,collation:'x; DROP'}})).toThrow();
  expect(()=>createStatements('mysql',target,{...mysql,columns:[{...mysql.columns[0],nullable:true}]})).toThrow();
});

it('binds the entire ordered group and rejects omitted statements, stale contracts and swapped columns',()=>{
  const ix={name:'ix_pair',unique:false,columns:['sku','store']},second={name:'ix_store',unique:false,columns:['store']};
  const indexed={...definition,indexes:[ix,second]};
  const indexSql=['CREATE INDEX main."ix_pair" ON "stock" ("sku", "store")',
    'CREATE INDEX main."ix_store" ON "stock" ("store")'];
  expect(createStatements('sqlite',target,indexed)).toEqual({sql,indexSql});
  expect(createStatements('postgresql',{...target,schema:'audit'},indexed).indexSql[0])
    .toBe('CREATE INDEX "ix_pair" ON "audit"."stock" ("sku", "store")');
  const mysql={...indexed,columns:indexed.columns.map((c,i)=>({...c,type:i?'int':'varchar(30)'})),
    mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
  const inline=createStatements('mysql',target,mysql);
  expect(inline.sql).toContain('KEY `ix_pair` (`sku`, `store`), KEY `ix_store` (`store`)');
  expect(inline.indexSql).toEqual([]);
  const input={...create,definition:indexed,indexSql};
  expect(createRequest('sqlite',input,false)).toEqual(input);
  const {indexes,...legacy}=indexed;
  const {indexSql:_,...oldCreate}=create;
  expect(()=>createRequest('sqlite',oldCreate as never,false)).toThrow();
  expect(()=>createRequest('sqlite',{...target,action:'probe',definition:legacy} as never,false)).toThrow();
  for(const altered of [[],indexSql.slice(1),indexSql.slice().reverse(),[...indexSql,'SELECT 1'],Array(2)]) {
    expect(()=>createRequest('sqlite',{...input,indexSql:altered},false)).toThrow();
  }
  for(const items of [[ix,ix],[second,ix],[ix,{...ix,name:'ix_PAIR'}],[{...ix,columns:[]}],[{...ix,columns:['SKU']}],
    [{...ix,columns:['sku','sku']}],[{...ix,columns:['missing']}],[{...ix,unique:'yes'} as never],[{...ix,name:'StocK'}],
    [{...ix,name:'sqlite_hidden'}],[{...ix,name:'bad;sql'}],Array(1),
    Array.from({length:33},(_,i)=>({...ix,name:'ix_'+String(i).padStart(2,'0')}))]) {
    expect(()=>createStatements('sqlite',target,{...indexed,indexes:items})).toThrow();
  }
  expect(()=>createStatements('postgresql',{...target,schema:'audit'},
    {...indexed,indexes:[{...ix,name:'stock_pkey'}]})).toThrow();
  expect(()=>createStatements('mysql',target,{...mysql,indexes:[{...ix,name:'primary'}]})).toThrow();
});

it('preserves literal defaults, unique indexes and separately named constraints without evaluating expressions',()=>{
  const d={...definition,columns:[
    {...definition.columns[0],defaultValue:{kind:'text' as const,value:"茶具 O'Reilly; --"}},
    {...definition.columns[1],defaultValue:{kind:'number' as const,value:'-32'}},
  ],indexes:[{name:'ux_sku',columns:['sku'],unique:true}],
    uniqueConstraints:[{name:'uq_pair',columns:['sku','store']}]};
  const clauses=`"sku" TEXT NOT NULL DEFAULT '茶具 O''Reilly; --', "store" INTEGER NOT NULL DEFAULT -32, PRIMARY KEY ("store", "sku"), CONSTRAINT "uq_pair" UNIQUE ("sku", "store")`;
  expect(createStatements('sqlite',target,d)).toEqual({sql:'CREATE TABLE main."stock" ('+clauses+')',
    indexSql:['CREATE UNIQUE INDEX main."ux_sku" ON "stock" ("sku")']});
  expect(createStatements('postgresql',{...target,schema:'main'},d)).toEqual({sql:'CREATE TABLE "main"."stock" ('+clauses+')',
    indexSql:['CREATE UNIQUE INDEX "ux_sku" ON "main"."stock" ("sku")']});
  const mysql={...d,uniqueConstraints:[],columns:d.columns.map((c,i)=>({...c,type:i?'int':'varchar(40)'})),
    mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
  expect(createStatements('mysql',target,mysql).sql).toContain("DEFAULT '茶具 O''Reilly; --', `store` int NOT NULL DEFAULT -32");
  expect(createStatements('mysql',target,mysql).sql).toContain('UNIQUE KEY `ux_sku` (`sku`)');
  const noPk={...mysql,primaryKey:[],indexes:[{name:'z_sku',columns:['sku'],unique:true},
    {name:'b_store',columns:['store'],unique:true},{name:'a_pair',columns:['sku','store'],unique:false}]};
  expect(createStatements('mysql',target,noPk).sql).toContain('UNIQUE KEY `z_sku` (`sku`), UNIQUE KEY `b_store` (`store`), KEY `a_pair`');
  expect(()=>createStatements('mysql',target,{...noPk,indexes:noPk.indexes.slice(1).reverse()})).toThrow();
  const [z,b,a]=noPk.indexes;
  const mixed={...definition,indexes:[a,z,b]};
  expect(createStatements('sqlite',target,mixed).indexSql[1]).toContain('UNIQUE INDEX main."z_sku"');
  expect(()=>createStatements('sqlite',target,{...mixed,indexes:[z,a,b]})).toThrow();
  expect(()=>createStatements('postgresql',{...target,schema:'audit'},mixed)).toThrow();
  expect(()=>createStatements('mysql',target,{...mysql,uniqueConstraints:d.uniqueConstraints})).toThrow();
  const pg={...target,schema:'main'};
  expect(createStatements('postgresql',pg,{...definition,columns:[...definition.columns,
    {name:'visible',type:'boolean',nullable:false,defaultValue:{kind:'boolean',value:'false'}}]}).sql)
    .toContain('"visible" boolean NOT NULL DEFAULT FALSE');
  for (const invalid of [{name:'ux_sku',columns:['sku']},{name:'stock_pkey',columns:['sku']},
      {name:null,columns:['sku']},{name:'uq',columns:['sku','sku']}]) {
    expect(()=>createStatements('postgresql',pg,{...d,uniqueConstraints:[invalid]})).toThrow();
  }
  const {uniqueConstraints,...legacy}=d;
  for(const invalid of [legacy,{...d,indexes:[{name:'ix',columns:['sku']}]},
    {...d,columns:[{name:'sku',type:'TEXT',nullable:false},d.columns[1]]},
    {...d,uniqueConstraints:[{name:null,columns:['missing']}]},
    {...d,uniqueConstraints:[{name:null,columns:['sku']},{name:'q',columns:['sku']}]}]){
    expect(()=>createStatements('sqlite',target,invalid as never)).toThrow();
  }
});

it('renders only native temporal defaults, matching MySQL precision and automatic update rules',()=>{
  const render=(engine:'mysql'|'postgresql'|'sqlite',type:string,clock:unknown,flags={})=>
    createStatements(engine,{...target,...(engine==='postgresql'&&{schema:'audit'})},{
      ...definition,primaryKey:[],columns:[{name:'a',type,nullable:true,defaultValue:clock as never,...flags}],
      ...(engine==='mysql'&&{mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}})}).sql;
  const time=(value='CURRENT_TIMESTAMP',precision:number|null=null)=>({kind:'clock',value,precision});
  expect(render('mysql','timestamp(6)',time(undefined,6),{updateClock:true}))
    .toContain('timestamp(6) NULL DEFAULT CURRENT_TIMESTAMP(6) ON UPDATE CURRENT_TIMESTAMP(6)');
  expect(render('mysql','datetime',time())).toContain('datetime DEFAULT CURRENT_TIMESTAMP');
  expect(render('postgresql','timestamp(4) with time zone',time(undefined,0))).toContain('DEFAULT CURRENT_TIMESTAMP(0)');
  expect(render('postgresql','timestamp without time zone',time('now'))).toContain('DEFAULT pg_catalog.now()');
  expect(render('postgresql','time without time zone',time('LOCALTIME',3))).toContain('DEFAULT LOCALTIME(3)');
  expect(render('sqlite','TEXT',time())).toContain('DEFAULT CURRENT_TIMESTAMP');
  expect(render('sqlite','TEXT',{kind:'text',value:'CURRENT_TIMESTAMP'})).toContain("DEFAULT 'CURRENT_TIMESTAMP'");
  for(const bad of [time("CURRENT_TIMESTAMP; SELECT 2"),time('current_timestamp'),time('now()'),time('clock_timestamp'),
      time(undefined,-1),time(undefined,7),time(undefined,0.5),time(undefined,NaN),{...time(),precision:'2'},
      {kind:'clock',value:'CURRENT_TIMESTAMP'},{...time(),raw:'CURRENT_TIME'}])
    expect(()=>render('postgresql','timestamp with time zone',bad)).toThrow();
  for(const task of [()=>render('sqlite','TEXT',time(undefined,0)),()=>render('sqlite','INTEGER',time()),
      ()=>render('mysql','timestamp(3)',time()),()=>render('mysql','timestamp(3)',time(undefined,2)),
      ()=>render('mysql','datetime',time('now')),()=>render('mysql','timestamp(7)',null),
      ()=>render('mysql','int',null,{updateClock:true}),()=>render('mysql','datetime',time(),{updateClock:false}),
      ()=>render('postgresql','date',time('CURRENT_DATE',1)),()=>render('postgresql','timestamp with time zone',time('now',1)),
      ()=>render('postgresql','text',time()),()=>render('postgresql','timestamp without time zone',time(),{updateClock:true}),
      ()=>render('postgresql','timestamp(7) with time zone',null),()=>render('sqlite','TEXT',time(),{updateClock:true})])
    expect(task).toThrow();
});

it('forbids malformed literals, incompatible types and out-of-range constants',()=>{
  const literal=(engine:'mysql'|'sqlite'|'postgresql',type:string,kind:string,value:string)=>
    createStatements(engine,{...target,...(engine==='postgresql'&&{schema:'audit'})},{
      columns:[{name:'a',type,nullable:true,defaultValue:{kind:kind as 'text',value}}],
      indexes:[],uniqueConstraints:[],foreignKeys:[],primaryKey:[],...(engine==='mysql'&&{mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}})});
  for(const v of ['+2','003','1+3','1; SELECT 2','1e2','1.1','9223372036854775808','NaN','1\n'])
    expect(()=>literal('sqlite','INTEGER','number',v)).toThrow();
  for(const v of ['0','-1','-9223372036854775808'])expect(literal('sqlite','INTEGER','number',v).sql).toContain('DEFAULT '+v);
  expect(literal('mysql','bigint unsigned','number','18446744073709551615').sql).toContain('18446744073709551615');
  expect(literal('postgresql','numeric(6,2)','number','-9999.01').sql).toContain('-9999.01');
  expect(literal('postgresql','text','text','').sql).toContain("DEFAULT ''");
  for (const [engine,type,kind,value] of [
    ['sqlite','TEXT','text','x\0'],['sqlite','TEXT','text','\u202Etxt'],['sqlite','TEXT','number','2'],
    ['mysql','varchar(3)','text','abcd'],['mysql','int unsigned','number','-1'],['mysql','decimal(5,2)','number','1000.12'],
    ['mysql','char(3)','text','a '],['mysql','decimal(5,2)','number','2.1'],
    ['mysql','varchar(8)','text','a\\b'],['postgresql','smallint','number','32768'],['postgresql','integer','text','2'],
    ['postgresql','numeric(6,2)','number','1.001'],['postgresql','boolean','boolean','TRUE OR true'],
    ['postgresql','character varying','sql','now()']]) {
    expect(()=>literal(engine as 'mysql',type,kind,value)).toThrow();
  }
});

it('binds every new referenced table, ordered columns and actions and rejects unverifiable proofs',()=>{
  const fk={name:'fk_catalog',columns:['store','sku'],table:'catalog',references:['store','sku'],
    onDelete:'CASCADE' as const,onUpdate:'NO ACTION' as const};
  const d={...definition,foreignKeys:[fk]};
  const visitor={...create,definition:d,parents:[{kind:'created' as const,table:'catalog',identity:expected,definition}],
    sql:sql.slice(0,-1)+', CONSTRAINT "fk_catalog" FOREIGN KEY ("store", "sku") REFERENCES "catalog" ("store", "sku") ON DELETE CASCADE ON UPDATE NO ACTION)'};
  expect(createRequest('sqlite',visitor,false)).toEqual(visitor);
  expect(createStatements('postgresql',{...target,schema:'store'},d).sql).toContain('REFERENCES "store"."catalog" ("store", "sku")');
  const parent=visitor.parents[0];
  const {kind:_,...legacyParent}=parent;
  const reference={...target,action:'reference' as const};
  expect(createRequest('sqlite',reference,false)).toEqual(reference);
  expect(()=>createRequest('sqlite',reference,true)).toThrow();
  expect(()=>createRequest('sqlite',{...reference,definition} as never,false)).toThrow();
  const existing={...legacyParent,kind:'existing' as const,revision:'c'.repeat(64)};
  expect(createRequest('sqlite',{...visitor,parents:[existing]},false)).toEqual({...visitor,parents:[existing]});
  for(const p of [legacyParent,{...parent,revision:existing.revision},{...parent,kind:'existing'},
    {...existing,revision:'f'},{...existing,kind:'source'},{...existing,keepRows:true}]) {
    expect(()=>createRequest('sqlite',{...visitor,parents:[p]} as never,false)).toThrow();
  }
  const {foreignKeys,...old}=d;
  const {parents,...oldRequest}=create;
  expect(()=>createRequest('sqlite',oldRequest as never,false)).toThrow();
  expect(()=>createStatements('sqlite',target,old as never)).toThrow();
  for(const item of [{...fk,columns:[]},{...fk,table:'other.catalog'},{...fk,onUpdate:'CASCADE; DROP'},
    {...fk,references:['missing']},{...fk,references:['sku','sku']},{...fk,extra:'hidden'}]) {
    expect(()=>createStatements('sqlite',target,{...d,foreignKeys:[item]} as never)).toThrow();
  }
  for (const parents of [[],[parent,parent],[{...parent,table:'other'}],[{...parent,identity:'bad'}],
    [{...parent,definition:{...definition,primaryKey:['sku','store']}}],[{...parent,extra:1}]]){
    expect(()=>createRequest('sqlite',{...visitor,parents} as never,false)).toThrow();
  }
  const self={...fk,table:target.table};
  expect(createStatements('sqlite',target,{...d,foreignKeys:[self]}).sql).toContain('REFERENCES "stock"');
  expect(()=>createStatements('postgresql',{...target,schema:'store'},{...d,primaryKey:[],
    foreignKeys:[self],indexes:[{name:'ux_late',columns:['store','sku'],unique:true}]})).toThrow();
});
