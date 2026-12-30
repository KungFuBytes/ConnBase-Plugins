import type {SqlAdapter} from '@host/sdk/adapter';
import type {ColumnMeta} from '@host/src/shared/types/database';
import type {ComparisonMapping,ComparisonPair} from '@host/src/shared/types/rowComparison';
import type {TransferTable} from '@host/src/shared/types/transfer';
import {ComparisonError} from '@host/src/shared/utils/comparisonRows';

type Target={table:TransferTable;type:string;adapter:SqlAdapter};
const unverified='无法确认转换目标的字符集，请检查目录读取权限和列定义。';

const pgTime=/^(time|timestamp)(?:\(([0-6])\))? (with(?:out)?) time zone$/i;

// information_schema.data_type omits fractional precision. Recover it also
// for ordinary name matching, before picking comparable fields or keys.
export async function precisePostgresColumns(adapter:SqlAdapter,table:TransferTable,columns:ColumnMeta[],signal:AbortSignal) {
  if (!columns.some(c=>pgTime.test(c.type))) return columns;
  const sql='SELECT a.attname AS field_name, pg_catalog.format_type(a.atttypid,a.atttypmod) AS declared '+
    'FROM pg_catalog.pg_attribute a JOIN pg_catalog.pg_class t ON t.oid=a.attrelid '+
    'JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace '+
    'WHERE n.nspname=$1 AND t.relname=$2 AND a.attnum>0 AND NOT a.attisdropped ORDER BY a.attnum';
  try {
    signal.throwIfAborted();
    const query=adapter.capabilities?.['sql.bound-query'];
    if (!query || !table.schema) throw Error();
    const response=await query(sql,[table.schema,table.table],table.database,signal);
    signal.throwIfAborted();
    const [set]=response.results;
    if (response.hasError || response.results.length!==1 || set.error || set.cancelled ||
        set.rowCount!==columns.length || set.rows.length!==columns.length) throw Error();
    return columns.map((column,i)=>{
      const {field_name,declared}=set.rows[i];
      if (field_name!==column.name || typeof declared!=='string') throw Error();
      const known=pgTime.exec(column.type.toLowerCase()),actual=pgTime.exec(declared.toLowerCase());
      if (!known && !actual) return column;
      if (!known || !actual || known[1]!==actual[1] || known[3]!==actual[3] ||
          (known[2]!==undefined && known[2]!==actual[2])) throw Error();
      return {...column,type:declared};
    });
  } catch {
    signal.throwIfAborted();
    throw new ComparisonError('无法核对 PostgreSQL 时间精度，请检查目录读取权限和列定义。');
  }
}

// Character counts alone cannot prove that the destination can represent the
// text. Query the column rather than assuming the server or table default.
async function encodings({adapter,type,table}:Target,names:Set<string>,signal:AbortSignal) {
  const result=new Map<string,string>();
  if (!names.size || type==='sqlite') return result;
  const pg=type==='postgresql';
  const sql=pg?
    'SELECT pg_catalog.pg_encoding_to_char(encoding) AS encoding FROM pg_catalog.pg_database WHERE datname=$1':
    'SELECT COLUMN_NAME AS field_name, CHARACTER_SET_NAME AS encoding FROM information_schema.COLUMNS '+
    'WHERE BINARY TABLE_SCHEMA=BINARY ? AND BINARY TABLE_NAME=BINARY ? AND CHARACTER_SET_NAME IS NOT NULL';
  const query=adapter.capabilities?.['sql.bound-query'];
  if (!query) throw new ComparisonError(unverified);
  try {
    signal.throwIfAborted();
    const response=await query(sql,pg?[table.database]:[table.database,table.table],table.database,signal);
    signal.throwIfAborted();
    const [set]=response.results;
    if (response.hasError || response.results.length!==1 || set.error || set.cancelled ||
        set.rows.length!==set.rowCount || (pg && set.rowCount!==1)) throw Error();
    for (const row of set.rows) {
      if (typeof row.encoding!=='string' || !row.encoding) throw Error();
      const encoding=row.encoding.toLowerCase();
      if (pg) for (const name of names) result.set(name,encoding);
      else if (typeof row.field_name==='string' && names.has(row.field_name)) {
        if (result.has(row.field_name)) throw Error();
        result.set(row.field_name,encoding);
      }
    }
    if (result.size!==names.size) throw Error();
    return result;
  } catch {
    signal.throwIfAborted();
    throw new ComparisonError(unverified);
  }
}

// Only use code points known to survive a round trip. The signed adapter
// additionally verifies actual stored values in its write transaction.
function representable(engine:string,encoding:string,value:string) {
  if (engine==='mysql') {
    if (encoding==='utf8mb4') return true;
    if (encoding==='utf8' || encoding==='utf8mb3') return !/[\u{10000}-\u{10ffff}]/u.test(value);
    if (encoding==='latin1') return !/[^\x00-\x7f\xa0-\xff]/.test(value);
  }
  if (engine==='postgresql') {
    if (encoding==='utf8') return true;
    if (encoding==='latin1') return !/[^\x00-\xff]/.test(value);
  }
  return !/[^\x00-\x7f]/.test(value);
}

export async function conversionTargets(target:Target,columns:ColumnMeta[],mapping:ComparisonMapping,signal:AbortSignal) {
  return validateDestinations(target,columns,mapping.kind==='names'?[]:mapping.pairs,signal);
}

export async function validateDestinations(target:Target,columns:ColumnMeta[],pairs:ComparisonPair[],signal:AbortSignal) {
  const converted=new Map<string,ColumnMeta>(),texts=new Set<string>();
  for (const {left,right,conversion} of pairs) {
    if (!conversion) continue;
    const column=columns.find(c=>c.name===right);
    if (!column || typeof column.nullable!=='boolean' || column.type!==conversion.to || target.type!==conversion.engine)
      throw new ComparisonError('转换目标的列定义不完整或已变化，请重新读取字段。');
    converted.set(left,column);
    if (conversion.kind==='text' || conversion.kind==='integerToText') texts.add(right);
  }
  const charset=await encodings(target,texts,signal);
  return (name:string,value:unknown)=>{
    const column=converted.get(name);
    if (!column) throw new ComparisonError('未找到对应的转换目标列。');
    if (value===null && !column.nullable)
      throw new ComparisonError('无法转换到右方列「'+column.name+'」，目标不接受空值。');
    const encoding=charset.get(column.name);
    if (encoding && typeof value==='string' && !representable(target.type,encoding,value))
      throw new ComparisonError('无法无损转换到右方列「'+column.name+'」，目标字符集无法保证保留原文。');
  };
}
