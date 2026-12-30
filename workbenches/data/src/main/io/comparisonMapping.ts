import { createHash, randomUUID } from 'node:crypto';
import type { SqlAdapter } from '@host/sdk/adapter';
import type { ComparisonColumn, ComparisonMapping, ComparisonMappingChoices } from '@host/src/shared/types/rowComparison';
import { canPairColumns } from '@host/src/shared/types/rowComparison';
import { conversionFor, sameConversion } from '@host/src/shared/utils/comparisonConversion';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { ComparisonError } from '@host/src/shared/utils/comparisonRows';

type Endpoint = { type:string; table:TransferTable; adapter:SqlAdapter };
const sessions = new WeakMap<object,string>();
const safeName = (name:string) => !!name.trim() && name.length<=1024 &&
  !/[\x00-\x1f\x7f;\ufffd\\\u202a-\u202e\u2066-\u2069\ud800-\udfff]|--|\/\*/u.test(name);

function identity({type,table,adapter}:Endpoint) {
  if (!sessions.has(adapter)) sessions.set(adapter,randomUUID());
  return [sessions.get(adapter),type,table.connectionId,table.database,table.schema,table.table];
}

// A table can be recreated with identical columns and values, even at the same
// SQLite root page. Two unavailable proofs never authorize a write.
export async function tableGeneration({type,table,adapter}:Endpoint,signal:AbortSignal) {
  const execute=adapter.capabilities?.['sql.bound-query'];
  if (!execute) return null;
  const {database,table:name,schema}=table;
  const inspect=async (sql:string,params:string[])=>{
    const response=await execute(sql,params,database,signal);
    const result=response.results[0];
    if (response.hasError || response.results.length!==1 || result.error || result.cancelled ||
        result.rowCount!==1 || result.rows.length!==1) return null;
    const id=result.rows[0].object_stamp;
    return (typeof id==='string' || Number.isSafeInteger(id)) && /^[1-9]\d{0,19}$/.test(String(id)) ? String(id) : null;
  };
  try {
    if (type==='sqlite') return await inspect(
      'SELECT v.schema_version AS object_stamp FROM main.pragma_schema_version() v '+
      "JOIN main.sqlite_master t ON t.name=? WHERE t.type='table'",[name]);
    if (type==='postgresql' && schema) return await inspect(
      'SELECT t.oid::text AS object_stamp FROM pg_catalog.pg_class t '+
      'JOIN pg_catalog.pg_namespace n ON t.relnamespace=n.oid WHERE n.nspname=$1 AND t.relname=$2',[schema,name]);
    // Do not guess the InnoDB filename encoding or combine partition identities.
    if (type==='mysql' && [database,name].every(n=>/^[A-Za-z0-9_$]+$/.test(n))) {
      // System variables are not bind markers. Keep this constant query
      // separate from the parameterized identifier lookup. The signed driver
      // independently verifies visibility inside the destination transaction.
      const status=await adapter.executeQuery('SELECT @@GLOBAL.partial_revokes AS revokes_enabled',database,signal);
      const [set]=status.results;
      if (status.hasError || status.results.length!==1 || set.error || set.cancelled ||
          set.rowCount!==1 || set.rows.length!==1 || String(set.rows[0].revokes_enabled)!=='0') return null;
      return await inspect(
        'SELECT CAST(TABLE_ID AS CHAR) AS object_stamp FROM information_schema.INNODB_TABLES WHERE BINARY NAME=BINARY ?',
        [database+'/'+name]);
    }
  } catch { signal.throwIfAborted(); }
  return null;
}

export async function mappingVersions(a:Endpoint,b:Endpoint,signal:AbortSignal,check:()=>void) {
  const read=async (endpoint:Endpoint)=>{
    signal.throwIfAborted();
    const id=await tableGeneration(endpoint,signal);
    signal.throwIfAborted();
    check();
    return id;
  };
  return [await read(a),await read(b)] as const;
}

export function mappingChoices(a:Endpoint,b:Endpoint,ca:ComparisonColumn[],cb:ComparisonColumn[],
    versions:Awaited<ReturnType<typeof mappingVersions>>):ComparisonMappingChoices {
  const describe=(columns:ComparisonColumn[])=>columns.map(({name,type,primaryKey})=>({name,type,primaryKey}));
  const left=describe(ca),right=describe(cb);
  if (![...left,...right].every(c=>safeName(c.name) && c.type.trim())) {
    throw new ComparisonError('字段映射包含不支持的列名或类型。');
  }
  const stamp=createHash('sha256').update(JSON.stringify([identity(a),identity(b),left,right,versions])).digest('hex');
  const engine=a.type;
  if (engine!==b.type || (engine!=='sqlite' && engine!=='mysql' && engine!=='postgresql'))
    throw new ComparisonError('字段映射要求两端使用同一受支持的数据库引擎。');
  return {kind:'mapping',engine,stamp,left,right};
}

// The primary key is never part of a business-key mapping. Physical names
// can overlap across sides, so only match roles within each side's own schema.
export function resolveMapping(mapping:ComparisonMapping,key:'primary'|'unique',
  current:ComparisonMappingChoices|undefined): ReadonlyMap<string,string>|undefined {
  const invalid='字段映射无效。请逐列核对主键、声明类型和转换方向，每列只能使用一次。';
  if (!mapping || typeof mapping!=='object' || Array.isArray(mapping)) throw new ComparisonError(invalid);
  if (mapping.kind==='names' && Object.keys(mapping).length===1) return undefined;
  const partial=mapping.kind==='partial';
  if ((!partial && mapping.kind!=='pairs') || mapping.key!==key || (partial && key!=='unique') ||
      Object.keys(mapping).length!==(partial?5:4) || !Array.isArray(mapping.pairs) || !current) {
    throw new ComparisonError(invalid);
  }
  const {left,right,stamp}=current;
  if (mapping.stamp!==stamp) throw new ComparisonError('连接、库表或列定义已变化，请刷新字段映射。');
  if (![left,right].every(side=>side.some(c=>c.primaryKey))) throw new ComparisonError('字段映射要求两张表都有主键。');
  const include=(c:ComparisonColumn)=>key==='primary' || !c.primaryKey;
  // Verify a complete partition of each side against the live catalog. A
  // missing selection, primary key, duplicate or reordered omission is invalid.
  const included=(columns:ComparisonColumn[],skip:string[])=>{
    if (!Array.isArray(skip) || Object.keys(skip).length!==skip.length) throw new ComparisonError(invalid);
    let i=0;
    const selected=columns.filter(include).filter(c=>{
      if (c.name!==skip[i]) return true;
      i++;
      return false;
    });
    if (i!==skip.length) throw new ComparisonError(invalid);
    return selected;
  };
  const omitted=partial ? mapping.omitted : {left:[],right:[]};
  if (!omitted || typeof omitted!=='object' || Array.isArray(omitted) || Object.keys(omitted).length!==2 ||
      !Object.hasOwn(omitted,'left') || !Object.hasOwn(omitted,'right')) throw new ComparisonError(invalid);
  const sources=included(left,omitted.left);
  const targets=new Map(included(right,omitted.right).map(c=>[c.name,c]));
  if (partial && (sources.length<2 || !(omitted.left.length+omitted.right.length))) {
    throw new ComparisonError('局部映射必须列明未映射列，并配对完整业务键和至少一个普通列。');
  }
  if (!sources.length || sources.length!==targets.size || sources.length!==mapping.pairs.length ||
      Object.keys(mapping.pairs).length!==sources.length) throw new ComparisonError(invalid);
  const result=new Map<string,string>();
  for (const [i,source] of sources.entries()) {
    const pair=mapping.pairs[i];
    if (!pair || typeof pair!=='object' || Array.isArray(pair) ||
        Object.keys(pair).length!==(Object.hasOwn(pair,'conversion')?3:2) ||
        pair.left!==source.name || !Object.hasOwn(pair,'left') || !Object.hasOwn(pair,'right')) {
      throw new ComparisonError(invalid);
    }
    const target=targets.get(pair.right);
    if (!target) throw new ComparisonError(invalid);
    if (Object.hasOwn(pair,'conversion')) {
      // Reconstruct from the live catalog. An unsupported pair cannot be
      // authorized by an empty descriptor or by changing its declared types.
      const expected=conversionFor(current.engine,source,target);
      if (!expected || !sameConversion(expected,pair.conversion)) throw new ComparisonError(invalid);
    } else if (!canPairColumns(source,target)) throw new ComparisonError(invalid);
    targets.delete(target.name);
    result.set(source.name,target.name);
  }
  return result;
}

export function rightField(mapping:ReadonlyMap<string,string>|undefined,name:string) {
  if (!mapping) return name;
  const field=mapping.get(name);
  if (!field) throw new ComparisonError('字段映射缺少右方列。');
  return field;
}
