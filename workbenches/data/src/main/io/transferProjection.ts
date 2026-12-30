import type {SqlAdapter,SqlBatch} from '@host/sdk/adapter';
import type {ColumnMeta,TableStructure} from '@host/src/shared/types/database';
import type {ComparisonEngine,ComparisonPair} from '@host/src/shared/types/rowComparison';
import type {TransferMapping,TransferTable,TransferMode,TransferConversion} from '@host/src/shared/types/transfer';
import {transferRule} from '@host/src/shared/utils/comparisonConversion';
import {ComparisonError} from '@host/src/shared/utils/comparisonRows';
import {precisePostgresColumns,validateDestinations} from './conversionTargets';
import {TransferConflict} from './transferReview';

type Side={adapter:SqlAdapter;type:string;table:TransferTable;structure:TableStructure};
function engine(type:string):ComparisonEngine {
  if (type==='mysql' || type==='postgresql' || type==='sqlite') return type;
  throw new TransferConflict('不支持该引擎的字段转换。');
}

async function columns({type,adapter,table,structure}:Side,signal:AbortSignal) {
  if (type!=='postgresql') return structure.columns;
  return precisePostgresColumns(adapter,{...table,schema:structure.schema},structure.columns,signal);
}

// The renderer chooses names only. Reconstruct every rule (including time
// precision and target encoding) during both preview and execution.
export async function transferProjection(mapping:TransferMapping[],mode:TransferMode,left:Side,right:Side,signal:AbortSignal) {
  try {
    return await prepare(mapping,mode,left,right,signal);
  } catch (error) {
    signal.throwIfAborted();
    if (error instanceof ComparisonError) throw new TransferConflict(error.message);
    throw error;
  }
}

async function prepare(mapping:TransferMapping[],mode:TransferMode,left:Side,right:Side,signal:AbortSignal) {
  const origin=engine(left.type),destination=engine(right.type);
  const source=await columns(left,signal),target=await columns(right,signal);
  const conversions:TransferConversion[]=[];
  const checks:ComparisonPair[]=[];
  const keys = target.filter(c=>c.primaryKey).map(c=>c.name);
  const sources = new Map(source.map(c=>[c.name,c]));
  const targets = new Map(target.map(c=>[c.name,c]));
  if (!keys.length || !source.some(c=>c.primaryKey)) throw Error('两张表都需要完整主键。');
  if (sources.size !== source.length || targets.size !== target.length || !Array.isArray(mapping) ||
      mapping.length!==source.length || new Set(mapping.map(m=>m.source)).size!==source.length) {
    throw Error('每个来源字段必须明确映射或跳过一次。');
  }
  const pairs:{from:string;to:ColumnMeta;convert?:NonNullable<ReturnType<typeof transferRule>>['convert'];
    detail?:TransferConversion}[]=[];
  for (const m of mapping) {
    const from=sources.get(m?.source);
    if (!from || Object.keys(m).some(k=>k!=='source'&&k!=='target')) throw Error('字段映射无效。');
    if (m.target===null && !from.primaryKey) continue;
    const to=m.target!==null && targets.get(m.target);
    if (!to || from.primaryKey!==to.primaryKey || pairs.some(p=>p.to.name===m.target)) {
      throw Error('请将主键一一映射到目标主键，目标字段不能重复。');
    }
    if (!from.type?.trim() || !to.type?.trim()) throw new TransferConflict('字段类型不完整，请刷新两端表结构。');
    let rule:ReturnType<typeof transferRule>;
    try { rule=transferRule(origin,destination,from.type,to.type); }
    catch (error) {
      if (error instanceof ComparisonError) throw new TransferConflict('字段「'+from.name+' → '+to.name+'」'+error.message);
      throw error;
    }
    let detail:TransferConversion|undefined;
    if (rule) {
      checks.push({left:from.name,right:to.name,conversion:rule.spec});
      detail={source:from.name,target:to.name,from:from.type,to:to.type,samples:[]};
      conversions.push(detail);
    }
    pairs.push({from:from.name,to,convert:rule?.convert,detail});
  }
  const fields=pairs.map(p=>p.to.name);
  if ((mode==='update'||mode==='upsert') && fields.length===keys.length)
    throw new TransferConflict('请至少映射一个待更新的非主键字段。');
  for (const col of target) {
    if (!fields.includes(col.name) && (col.primaryKey || (mode!=='update' && !col.autoIncrement && !col.nullable && col.defaultValue===null))) {
      throw Error('缺少目标表主键或必填字段「'+col.name+'」。');
    }
  }
  const verify=await validateDestinations(right,target,checks,signal);
  let sampleBytes=0;
  const map=(rows:SqlBatch,start:number)=>rows.map((row,i)=>Object.fromEntries(pairs.map(({from,to,convert,detail})=>{
    const raw=row[from];
    let v=raw;
    if (convert && detail) {
      try {
        v=convert(raw);
        verify(from,v);
      } catch (error) {
        if (error instanceof ComparisonError)
          throw new TransferConflict('第 '+(start+i+1)+' 行字段「'+from+' → '+to.name+'」'+error.message);
        throw error;
      }
      if (start+i<5) {
        // Keep only values that passed the scalar parser, never skipped fields.
        sampleBytes+=Buffer.byteLength(JSON.stringify(raw));
        if (sampleBytes>4*1024*1024) throw new TransferConflict('转换预览样本超过 4 MiB，请缩小范围。');
        detail.samples.push(raw as string|number|null);
      }
    }
    const valid = v===null ? !to.primaryKey && to.nullable :
      typeof v==='boolean' || (typeof v==='string' && !v.includes('\0')) ||
      (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
    if (!valid) throw new TransferConflict('第 '+(start+i+1)+' 行字段「'+from+'」不能无损传输。');
    return [to.name,v];
  })));
  // Bind the precise declarations as well as the adapter's ordinary metadata.
  return {keys,fields,map,conversions,types:[origin,destination,source.map(c=>c.type),target.map(c=>c.type)]};
}
