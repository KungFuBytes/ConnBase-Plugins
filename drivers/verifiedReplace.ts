import { qualifyTable, quoteIdent } from '../sdk/driver';
import { verifiedBatches, type SqlBatch, type SqlAppendRequest } from './tableStream';

/** One isolated target snapshot. Review once before deletion. Verify once before commit. */
export type SqlVerifiedReplace = (
  req: SqlAppendRequest & {preview:boolean},
  review: (state:{identity:string;rows:SqlBatch})=>Promise<SqlBatch|undefined>,
  verified: ()=>void, signal:AbortSignal
)=>Promise<void>;

type Engine='mysql'|'postgresql'|'sqlite';
type Request=Parameters<SqlVerifiedReplace>[0];
type Access={select:Parameters<typeof verifiedBatches>[3];write:Parameters<typeof verifiedBatches>[2]};
const invalid='整表覆盖需要明确的目标表、全部列和完整主键。';
const mismatch='覆盖前后行数或回读结果不一致。';
const limit='整表覆盖每端最多 10 万行、100 万个单元格、32 MiB。';
const clean=(value:string)=>!/[\0\ufffd\ud800-\udfff]/u.test(value);
function name(value:unknown):value is string {
  return typeof value==='string' && value.length<=512 && !!value.trim() && !value.includes('\\') && clean(value);
}

export function replaceRequest(req:Request,engine:Engine):Request {
  if (!req || typeof req.preview!=='boolean' || !name(req.database) || !name(req.table) ||
      (req.schema!==undefined && (engine!=='postgresql' || !name(req.schema))) ||
      Object.keys(req).some(k=>!['database','schema','table','fields','keys','preview'].includes(k)) ||
      !Array.isArray(req.fields) || !Array.isArray(req.keys) || !req.keys.length ||
      req.fields.length>(engine==='sqlite'?900:4096) || !Array.from(req.fields).every(name) ||
      new Set(req.fields).size!==req.fields.length || new Set(req.keys).size!==req.keys.length ||
      !Array.from(req.keys).every(k=>req.fields.includes(k))) throw Error(invalid);
  return {...req,fields:[...req.fields],keys:[...req.keys]};
}

function inspect(rows:SqlBatch,{fields,keys}:Request) {
  if (!Array.isArray(rows) || rows.length>100_000 || rows.length*fields.length>1_000_000) throw Error(limit);
  const seen=new Set<string>(),values=new Set<string>();
  let bytes=0;
  for (const row of rows) {
    if (!row || Object.keys(row).length!==fields.length || keys.some(k=>row[k]==null)) throw Error(invalid);
    const cells=fields.map(name=>{
      const v=row[name];
      if (!Object.hasOwn(row,name) || !(v===null || typeof v==='boolean' || (typeof v==='string' && clean(v)) ||
          (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v)||Number.isSafeInteger(v))))) {
        throw Error('整表覆盖遇到无法无损核对的值。');
      }
      return v;
    });
    bytes+=Buffer.byteLength(JSON.stringify(cells));
    if (bytes>32*1024*1024) throw Error(limit);
    // Match the exact scalar representations accepted by verifiedBatches.
    const key=JSON.stringify(keys.map(k=>String(row[k])));
    if (seen.has(key)) throw Error('整表覆盖的主键重复或无法区分。');
    seen.add(key);
    values.add(JSON.stringify(cells.map(v=>v===null?null:String(v))));
  }
  return values;
}

/** The adapter owns a transaction or private file, including metadata and range locks. */
export async function replaceRows(engine:Engine,req:Request,identity:string,review:Parameters<SqlVerifiedReplace>[1],
  verified:()=>void,signal:AbortSignal,{select,write}:Access) {
  if (typeof identity!=='string' || !identity || typeof verified!=='function') throw Error(invalid);
  const quote=(name:string)=>quoteIdent(name,engine);
  const table=engine==='sqlite'?'main.'+quote(req.table):qualifyTable(req.table,engine,req.database,req.schema);
  const from=table+(engine==='mysql'?' FORCE INDEX (PRIMARY)':'');
  const lock=engine==='mysql'&&!req.preview?' FOR UPDATE':'';
  const scan=async()=>{
    signal.throwIfAborted();
    const max=Math.min(100_000,Math.floor(1_000_000/req.fields.length));
    const suffix=' FROM '+from+' ORDER BY '+req.keys.map(quote).join(', ')+' LIMIT '+(max+1)+lock;
    // mysql2 and pg buffer the result. Fetch only one length per row first,
    // in the same repeatable snapshot or under the same locks as the value scan.
    let count:number|undefined;
    if (engine!=='sqlite') {
      const sizes=req.fields.map(f=>engine==='mysql'
        ? 'COALESCE(OCTET_LENGTH('+quote(f)+'),0)'
        : 'COALESCE(OCTET_LENGTH('+quote(f)+'::text),0)::bigint');
      const lengths=await select('SELECT '+sizes.join(' + ')+suffix,[]);
      signal.throwIfAborted();
      count=lengths.length;
      if (count>max) throw Error(limit);
      let bytes=0;
      for (const row of lengths) {
        if (row.length!==1 || !/^\d+$/.test(String(row[0])) || (bytes+=Number(row[0]))>32*1024*1024) throw Error(limit);
      }
    }
    const records=await select('SELECT '+req.fields.map(quote).join(', ')+suffix,[]);
    if (count!==undefined && records.length!==count) throw Error(mismatch);
    signal.throwIfAborted();
    return records.map(values=>{
      if (!Array.isArray(values) || values.length!==req.fields.length) throw Error(mismatch);
      return Object.fromEntries(req.fields.map((f,i)=>[f,values[i]]));
    });
  };
  const before=await scan();
  inspect(before,req);
  const count=before.length;
  const proposed=await review({identity,rows:before});
  signal.throwIfAborted();
  if (req.preview) {
    if (proposed!==undefined) throw Error(invalid);
    return;
  }
  if (!proposed?.length) throw Error('空来源不能覆盖目标表。');
  const expected=inspect(proposed,req);
  const insert=verifiedBatches(engine,req,write,select,signal);
  if (await write('DELETE FROM '+table,[])!==count) throw Error(mismatch);
  for(let offset=0;offset<proposed.length;offset+=128) {
    signal.throwIfAborted();
    await insert(proposed.slice(offset,offset+128));
    await new Promise<void>(resolve=>setImmediate(resolve));
  }
  const final=inspect(await scan(),req);
  if (final.size!==expected.size || [...final].some(v=>!expected.has(v))) throw Error(mismatch);
  signal.throwIfAborted();
  verified();
  signal.throwIfAborted();
}
