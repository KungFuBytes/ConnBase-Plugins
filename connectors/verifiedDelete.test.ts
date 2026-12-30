import { describe, expect, it, vi } from 'vitest';
import { deleteRequest, deleteRows } from '../drivers/verifiedDelete';

const expected='a'.repeat(64);
const base={database:'db',table:'items',fields:['k','code','memo'],keys:['k','code']};
const rows=[{k:1,code:"' OR 1=1",memo:null},{k:1,code:'b',memo:'reviewed'}];
const req=()=>deleteRequest({...base,action:'apply',rows,expected},'postgresql');
const signal=new AbortController().signal;
const run=(select:()=>Promise<unknown[][]>,write:()=>Promise<number>=vi.fn(async()=>1),verified:()=>Promise<void>=vi.fn(async()=>{}),id=expected)=>
  deleteRows('postgresql',req(),id,verified,signal,{select,write});

describe('selected delete',()=>{
  it('refuses ambiguous scope, invalid scalars and extra input',()=>{
    for (const change of [{rows:[]},{rows:[rows[0],rows[0]]},{rows:[{...rows[0],memo:{}}]},
      {rows:[{...rows[1],k:null}]},{rows:[{k:1,code:'a'}]},{rows:Array(501).fill(rows[0])},
      {expected:'x'},{sql:'DELETE'},{action:'inspect'},{action:'anything'}]) {
      expect(()=>deleteRequest({...base,action:'preview',rows,expected,...change} as any,'postgresql')).toThrow();
    }
  });
  it('checks every original before writing and reads back the exact composite keys before commit',async()=>{
    const calls:string[]=[];
    const select=vi.fn(async()=>{calls.push('read');return calls.length<=2?[Object.values(rows[calls.length-1])]:[]});
    const write=vi.fn(async()=>{calls.push('delete');return 1});
    await run(select,write,async()=>{calls.push('verified')});
    expect(calls).toEqual(['read','read','delete','delete','read','read','verified']);
    expect(write).toHaveBeenNthCalledWith(1,'DELETE FROM "public"."items" WHERE "k" = $1 AND "code" = $2',[1,rows[0].code]);
  });
  it('fails on table replacement, concurrent edits to ignored columns, wrong counts and residual rows',async()=>{
    const write=vi.fn(async()=>1),verified=vi.fn(async()=>{});
    const select=()=>vi.fn().mockResolvedValueOnce([Object.values(rows[0])]).mockResolvedValueOnce([Object.values(rows[1])]);
    await expect(run(select(),write,verified,'b'.repeat(64))).rejects.toThrow();
    await expect(run(vi.fn().mockResolvedValue([Object.values(rows[0])]),write,verified)).rejects.toThrow();
    expect(write).not.toHaveBeenCalled();
    await expect(run(select(),async()=>0,verified)).rejects.toThrow();
    await expect(run(select().mockResolvedValue([[1]]),write,verified)).rejects.toThrow();
    expect(verified).not.toHaveBeenCalled();
  });
});
