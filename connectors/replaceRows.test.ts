import { describe,it,expect,vi } from 'vitest';
import { replaceRequest,replaceRows,type SqlVerifiedReplace } from '../drivers/verifiedReplace';

const input={database:'demo',table:'target',fields:['id','value'],keys:['id'],preview:false};
const rows=[{id:2,value:'new'},{id:1,value:null}];
const before=[[9,'old']];
const after=[[1,null],[2,'new']];
const next=async()=>rows;

describe.each(['mysql','postgresql','sqlite'] as const)('%s verified table replacement',engine=>{
  function fixture(preview=false) {
    const req=replaceRequest({...input,preview},engine);
    const select=vi.fn(async(sql:string)=>sql.includes(' WHERE ')?after:before);
    const size=vi.fn(async(_sql:string)=>[[4],[4]]).mockResolvedValueOnce([[4]]);
    const write=vi.fn(async(sql:string)=>sql.startsWith('DELETE')?1:2);
    const verified=vi.fn(),control=new AbortController();
    const run=(review:Parameters<SqlVerifiedReplace>[1])=>replaceRows(engine,req,'table:1',review,verified,control.signal,{
      select:(sql)=>sql.includes('OCTET_LENGTH(')?size(sql):select(sql),write});
    return {select,size,write,verified,control,run};
  }
  if (engine!=='sqlite') it('rejects an oversized network result without loading its values',async()=>{
    const f=fixture();
    f.size.mockReset().mockResolvedValueOnce([[32*1024*1024],[1]]);
    await expect(f.run(next)).rejects.toThrow('32 MiB');
    expect(f.select).not.toHaveBeenCalled();
    expect(f.write).not.toHaveBeenCalled();
    if (engine==='mysql') expect(f.size.mock.calls[0][0]).toMatch(/FORCE INDEX .*FOR UPDATE$/);
  });
  it('exposes a complete preview without mutation and checks final contents independent of sort order',async()=>{
    const preview=fixture(true),read=vi.fn(async()=>undefined);
    await preview.run(read);
    expect(read).toHaveBeenCalledWith({identity:'table:1',rows:[{id:9,value:'old'}]});
    expect(preview.write).not.toHaveBeenCalled();
    expect(preview.verified).not.toHaveBeenCalled();
    const f=fixture();
    f.select.mockResolvedValueOnce(before).mockResolvedValueOnce(after).mockResolvedValueOnce(after);
    await f.run(next);
    expect(f.write.mock.calls[0][0]).toMatch(/^DELETE FROM /);
    expect(f.write.mock.calls[1][0]).toMatch(/^INSERT/);
    expect(f.verified).toHaveBeenCalledTimes(1);
    if(engine==='mysql')expect(f.select.mock.calls[0][0]).toMatch(/FORCE INDEX .*FOR UPDATE$/);
  });
  it('requires a complete nonempty replacement before DELETE and rejects obsolete request shapes',async()=>{
    for(const bad of [{preview:undefined},{filter:{}},{mode:'append'},{fields:['id','id']},{keys:[]},{keys:['bad']}])
      expect(()=>replaceRequest({...input,...bad} as typeof input,engine)).toThrow();
    for(const proposed of [undefined,[],[{id:2}],[rows[0],rows[0]],[{id:4,value:'\0'}],[{id:null,value:1}]]) {
      const f=fixture();
      await expect(f.run(async()=>proposed)).rejects.toThrow();
      expect(f.write).not.toHaveBeenCalled();
    }
    const f=fixture(true);
    await expect(f.run(next)).rejects.toThrow();
    expect(f.write).not.toHaveBeenCalled();
  });
  it('stops at a rejected review, abort, wrong delete count, or unobserved side effect',async()=>{
    const changed=fixture();
    await expect(changed.run(async()=>{throw Error('changed');})).rejects.toThrow('changed');
    expect(changed.write).not.toHaveBeenCalled();
    const canceled=fixture();
    await expect(canceled.run(async()=>{canceled.control.abort();return rows;})).rejects.toThrow();
    expect(canceled.write).not.toHaveBeenCalled();
    const count=fixture();
    count.write.mockResolvedValueOnce(2);
    await expect(count.run(next)).rejects.toThrow();
    expect(count.write).toHaveBeenCalledTimes(1);
    const bad=fixture();
    bad.select.mockResolvedValueOnce(before).mockResolvedValueOnce(after).mockResolvedValueOnce([[1,''],[2,'new']]);
    await expect(bad.run(next)).rejects.toThrow();
    expect(bad.verified).not.toHaveBeenCalled();
  });
});
