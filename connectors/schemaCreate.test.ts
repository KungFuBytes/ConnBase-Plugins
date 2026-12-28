import {expect,it} from 'vitest';
import {createRequest,createStatement} from '../drivers/schemaCreate';

const target={database:'shop',table:'stock'};
const definition={columns:[{name:'sku',type:'TEXT',nullable:false},{name:'store',type:'INTEGER',nullable:false}],
  primaryKey:['store','sku']};
const expected='a'.repeat(64);
const sql='CREATE TABLE main."stock" ("sku" TEXT NOT NULL, "store" INTEGER NOT NULL, PRIMARY KEY ("store", "sku"))';
const create={...target,action:'create' as const,definition,sql,expected};

it('derives a single scoped statement from the ordered definition, never from untrusted SQL',()=>{
  expect(createRequest('sqlite',create,false)).toEqual(create);
  expect(createStatement('sqlite',target,definition)).toBe(sql);
  expect(createStatement('postgresql',{...target,schema:'audit'},definition)).toBe(sql.replace('main.', '"audit".'));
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
  ]) expect(()=>createStatement('sqlite',target,d as typeof definition)).toThrow();
  const mysql={columns:[{name:'id',type:'int',nullable:false}],primaryKey:['id'],
    mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}};
  expect(createStatement('mysql',target,mysql)).toContain('ENGINE=InnoDB DEFAULT CHARSET=utf8mb4 COLLATE=utf8mb4_bin');
  expect(()=>createStatement('mysql',target,{...mysql,mysql:{...mysql.mysql,collation:'x; DROP'}})).toThrow();
  expect(()=>createStatement('mysql',target,{...mysql,columns:[{...mysql.columns[0],nullable:true}]})).toThrow();
});
