import { qualifyTable, quoteIdent } from '../sdk/driver';
import { replaceRequest } from './verifiedReplace';
import type { SqlAppendRequest, SqlBatch, verifiedBatches } from './tableStream';

export type SqlVerifiedDelete = (
  req: SqlAppendRequest & ({action:'inspect'} | {action:'preview'|'apply'; expected:string; rows:SqlBatch}),
  beforeCommit: ()=>Promise<void>, signal: AbortSignal
)=>Promise<string>;

type Engine='mysql'|'postgresql'|'sqlite';
type Request=Parameters<SqlVerifiedDelete>[0];
type Access={select:Parameters<typeof verifiedBatches>[3];write:Parameters<typeof verifiedBatches>[2]};
const invalid='仅能按完整主键核对 1 至 500 行原值，合计不得超过 8 MiB。';
const changed='右方表、行或原值已变化，请重新对比。';
const digest=(s:unknown)=>typeof s==='string' && /^[a-f0-9]{64}$/.test(s);
const scalar=(v:unknown)=>v===null || typeof v==='boolean' ||
  (typeof v==='string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
  (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v)||Number.isSafeInteger(v)));

export function deleteRequest(input:Request, engine:Engine) {
  const {action,database,schema,table,fields,keys}=input;
  const base=replaceRequest({database,schema,table,fields,keys,preview:action!=='apply'},engine);
  const allowed=['action','database','schema','table','fields','keys'];
  if (action!=='inspect') allowed.push('expected','rows');
  if (Object.keys(input).some(k=>!allowed.includes(k))) throw Error(invalid);
  if (action==='inspect') return {...base,action} as const;
  if (!['preview','apply'].includes(action) || !digest(input.expected) ||
      !Array.isArray(input.rows) || !input.rows.length || input.rows.length>500) throw Error(invalid);
  let size=0;
  const seen=new Set<string>(),rows:SqlBatch=[];
  for (const row of input.rows) {
    if (!row || Array.isArray(row) || Object.keys(row).length!==fields.length ||
        !fields.every(f=>Object.hasOwn(row,f) && scalar(row[f])) || keys.some(k=>row[k]==null)) throw Error(invalid);
    const key=JSON.stringify(keys.map(k=>String(row[k])));
    if (seen.has(key) || (size+=Buffer.byteLength(JSON.stringify(row)))>8*1024*1024) throw Error(invalid);
    seen.add(key);
    rows.push({...row});
  }
  return {...base,action,expected:input.expected,rows} as const;
}

/** Caller holds table metadata locks and a transaction (or a private SQLite copy). */
export async function deleteRows(engine:Engine,req:ReturnType<typeof deleteRequest>,identity:string,
  beforeCommit:()=>Promise<void>,signal:AbortSignal,{select,write}:Access) {
  signal.throwIfAborted();
  if (!digest(identity)) throw Error(changed);
  if (req.action==='inspect') return identity;
  if (identity!==req.expected || typeof beforeCommit!=='function') throw Error(changed);
  const quote=(s:string)=>quoteIdent(s,engine);
  const table=engine==='sqlite'?'main.'+quote(req.table):qualifyTable(req.table,engine,req.database,req.schema);
  const where=' WHERE '+req.keys.map((k,i)=>quote(k)+' = '+(engine==='postgresql'?'$'+(i+1):'?')).join(' AND ');
  const from=' FROM '+table+where;
  const limit=' LIMIT 2'+(engine==='mysql'&&!req.preview?' FOR UPDATE':'');
  const columns=req.fields.map(quote).map(f=>{
    // sql.js can truncate a string at NUL or consume its leading BOM.
    if (engine==='sqlite') return "CASE WHEN typeof("+f+")='text' AND (instr("+f+",char(0))>0 OR instr("+f+",char(65279))=1) THEN zeroblob(1) ELSE "+f+" END";
    return f;
  });
  const params=req.rows.map(row=>req.keys.map(k=>row[k] as string|number|boolean));
  // Bound the amount returned even if another writer replaced a short value with a huge one.
  const sizes=req.fields.map(f=>engine==='mysql'?'COALESCE(OCTET_LENGTH('+quote(f)+'),0)':
    'COALESCE(OCTET_LENGTH('+quote(f)+'::text),0)::bigint');
  const sql='SELECT '+columns.join(', ')+from+(engine==='sqlite'?'':' AND ('+sizes.join(' + ')+')<=8388608')+limit;
  for (const [i,args] of params.entries()) {
    signal.throwIfAborted();
    const values=await select(sql,args);
    if (values.length!==1 || values[0].length!==req.fields.length ||
        req.fields.some((f,j)=>values[0][j]!==req.rows[i][f])) throw Error(changed);
  }
  if (req.preview) return identity;
  for (const args of params) {
    signal.throwIfAborted();
    if (await write('DELETE FROM '+table+where,args)!==1) throw Error(changed);
  }
  for (const args of params) {
    signal.throwIfAborted();
    if ((await select('SELECT 1'+from+limit,args)).length) throw Error(changed);
  }
  signal.throwIfAborted();
  await beforeCommit();
  signal.throwIfAborted();
  return identity;
}
