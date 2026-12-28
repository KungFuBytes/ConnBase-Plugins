import {expect,it} from 'vitest';
import {createRequest,createStatements} from '../drivers/schemaCreate';

const target={database:'shop',table:'stock'};
const definition={columns:[{name:'sku',type:'TEXT',nullable:false},{name:'store',type:'INTEGER',nullable:false}],
  primaryKey:['store','sku'],indexes:[]};
const expected='a'.repeat(64);
const sql='CREATE TABLE main."stock" ("sku" TEXT NOT NULL, "store" INTEGER NOT NULL, PRIMARY KEY ("store", "sku"))';
const create={...target,action:'create' as const,definition,sql,indexSql:[],expected};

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
  const mysql={columns:[{name:'id',type:'int',nullable:false}],primaryKey:['id'],indexes:[],
    mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
  expect(createStatements('mysql',target,mysql).sql).toContain('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
  expect(()=>createStatements('mysql',target,{...mysql,mysql:{...mysql.mysql,collation:'x; DROP'}})).toThrow();
  expect(()=>createStatements('mysql',target,{...mysql,columns:[{...mysql.columns[0],nullable:true}]})).toThrow();
});

it('binds the entire ordered group and rejects omitted statements, stale contracts and swapped columns',()=>{
  const ix={name:'ix_pair',columns:['sku','store']},second={name:'ix_store',columns:['store']};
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
    [{...ix,columns:['sku','sku']}],[{...ix,columns:['missing']}],[{...ix,unique:true}],[{...ix,name:'StocK'}],
    [{...ix,name:'sqlite_hidden'}],[{...ix,name:'bad;sql'}],Array(1),
    Array.from({length:33},(_,i)=>({...ix,name:'ix_'+String(i).padStart(2,'0')}))]) {
    expect(()=>createStatements('sqlite',target,{...indexed,indexes:items})).toThrow();
  }
  expect(()=>createStatements('postgresql',{...target,schema:'audit'},
    {...indexed,indexes:[{...ix,name:'stock_pkey'}]})).toThrow();
  expect(()=>createStatements('mysql',target,{...mysql,indexes:[{...ix,name:'primary'}]})).toThrow();
});
