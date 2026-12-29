import {describe,expect,it} from 'vitest';
import {cycleRequest,cycleStatements,type CycleRequest} from '../drivers/schemaCycle';
import type {CreateDefinition} from '../drivers/schemaCreate';

function pair(engine:'mysql'|'postgresql'|'sqlite') {
  const mysql=engine==='mysql',pg=engine==='postgresql';
  const where={database:'biz',schema:pg?'public':undefined};
  const names=['offices','staff'];
  const members=names.map((table,i)=>{
    const definition:CreateDefinition={
      columns:['id','ref'].map(name=>({name,type:mysql?'int':pg?'integer':'INTEGER',nullable:name==='ref',defaultValue:null})),
      primaryKey:['id'],indexes:mysql?[{name:'ix_ref',columns:['ref'],unique:false}]:[],uniqueConstraints:[],
      foreignKeys:[{name:'fk_'+table,table:names[1-i],columns:['ref'],references:['id'],onDelete:'NO ACTION',onUpdate:'NO ACTION'}],
      ...(mysql && {mysql:{charset:'utf8mb4',collation:'utf8mb4_bin'}}),
    };
    return {table,definition,expected:String(i).repeat(64),...cycleStatements(engine,{...where,table},definition,new Set(names))};
  });
  return {action:'create',...where,members,parents:[]} satisfies CycleRequest;
}
describe('reviewed cycles',()=>{
  it.each(['mysql','postgresql','sqlite'] as const)('%s reproduces every statement and rejects forged plans',engine=>{
    const req=pair(engine);
    const actual=cycleRequest(engine,req,false);
    expect(actual).toEqual(req);
    expect(actual.members[0]).not.toBe(req.members[0]);
    expect(req.members[0].sql.includes('FOREIGN KEY')).toBe(engine==='sqlite');
    if(engine==='sqlite') expect(req.members[1].alterSql).toBeNull();
    else expect(req.members[1].alterSql).toMatch(/^ALTER TABLE .* ADD CONSTRAINT .* FOREIGN KEY .* REFERENCES .*offices/);
    expect(()=>cycleRequest(engine,req,true)).toThrow();
    for(const patch of [{sql:'arbitrary'},{alterSql:'arbitrary'},{expected:'bad'},{indexSql:['arbitrary']},{raw:'arbitrary'}]){
      const forged=structuredClone(req);
      Object.assign(forged.members[0],patch);
      expect(()=>cycleRequest(engine,forged,false)).toThrow();
    }
    expect(()=>cycleRequest(engine,{...req,members:[req.members[0],req.members[0]]},false)).toThrow();
    expect(()=>cycleRequest(engine,{...req,action:'probe'} as CycleRequest,false)).toThrow();
    const member=req.members[0];
    member.definition.foreignKeys=[];
    if(engine==='sqlite'){
      Object.assign(member,cycleStatements(engine,{...req,table:member.table},member.definition,new Set(['staff','offices'])));
      expect(()=>cycleRequest(engine,req,false)).toThrow();
    }
  });
});
