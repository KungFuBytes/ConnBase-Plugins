import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import type {ColumnMeta} from '@host/src/shared/types/database';
import type {TransferTable} from '@host/src/shared/types/transfer';
import type {ComparisonSummary} from '@host/src/shared/types/rowComparison';
import {isProduction} from '@host/src/shared/utils/production';
import {ComparisonError} from '@host/src/shared/utils/comparisonRows';
import {inspectTable} from '@host/src/main/ipc/schemaPlan';

export type SyncScope={
  sync:ComparisonSummary['sync'];
  recheck:(signal:AbortSignal)=>Promise<void>;
};
const changed='连接、权限或表结构已变化，请重新对比。';
const temporal=/^(?:datetime|time|timestamp)(?:\(| |$)/i;

// Read-only comparison can still run on views or on a session that cannot prove its write scope.
export async function captureScope(registry:ConnectionRegistry,left:TransferTable,right:TransferTable,
    columns:ColumnMeta[][],excluded:string[],signal:AbortSignal):Promise<SyncScope> {
  const dest=registry.getSession(right.connectionId);
  const production=isProduction(dest.config,right.database);
  const disabled=(message:string):SyncScope=>({sync:{production,disabled:message},recheck:async()=>{
    throw new ComparisonError(message);
  }});
  if (dest.config.readOnly) return disabled('目标连接只读。');
  if (excluded.length) return disabled('两表有未参与对比的字段，无法完整核对原值。');
  if (!columns[0].some(c=>!c.primaryKey)) return disabled('仅有主键，没有可同步的普通列。');
  const src=registry.getSqlAdapter(left.connectionId),dst=registry.getSqlAdapter(right.connectionId);
  if (typeof dst.capabilities?.['sql.verified-merge']!=='function' ||
      typeof src.capabilities?.['sql.schema-session']!=='function' ||
      typeof dst.capabilities?.['sql.schema-session']!=='function' ||
      (dest.config.type==='sqlite' && src.capabilities?.['sql.committed-stream']!==true)) {
    return disabled('请更新两端连接器，以核对表身份、已提交数据和目标原值。');
  }

  // One PostgreSQL server may answer on several addresses. Its table identity
  // includes the address, so different digests alone cannot exclude a self-write.
  async function postmasters(abort:AbortSignal) {
    if (dest.config.type!=='postgresql' || left.connectionId===right.connectionId ||
        left.database!==right.database || (left.schema??'public')!==(right.schema??'public') ||
        left.table!==right.table) return '';
    const sql='SELECT EXTRACT(EPOCH FROM pg_catalog.pg_postmaster_start_time())::text AS cb_started';
    async function started(adapter:typeof src) {
      abort.throwIfAborted();
      const {hasError,results}=await adapter.executeQuery(sql,left.database,abort);
      abort.throwIfAborted();
      const [set]=results;
      const value=set?.rows[0]?.cb_started;
      if (hasError!==false || results.length!==1 || set.sql!==sql || set.error || set.cancelled ||
          set.columns.length!==1 || set.columns[0].name!=='cb_started' || set.rowCount!==1 ||
          set.rows.length!==1 || Object.keys(set.rows[0]).length!==1 ||
          typeof value!=='string' || !/^[1-9]\d{0,9}(?:\.\d{1,6})?$/.test(value)) throw Error(changed);
      const [seconds,fraction='']=value.split('.');
      return seconds+'.'+fraction.padEnd(6,'0');
    }
    const a=await started(src),b=await started(dst);
    if (a===b) throw Error(changed);
    return a+':'+b;
  }

  async function read(index:number,abort:AbortSignal) {
    const table=index===0?left:right;
    const fn=(index===0?src:dst).capabilities!['sql.schema-session']!;
    let stamp:string|undefined;
    const {database,schema,table:name}=table;
    abort.throwIfAborted();
    await fn({database,schema,table:name,write:false},async session=>{
      if (stamp) throw Error(changed);
      const snapshot=await inspectTable(session,table);
      const fields=snapshot.structure.columns;
      if (fields.length!==columns[index].length || fields.some((c,i)=>{
        const expected=columns[index][i];
        if (c.name!==expected.name || c.primaryKey!==expected.primaryKey) return true;
        // These types use the same catalog spelling in both snapshots. Do not
        // authorize a mapping across a concurrent change to fractional seconds.
        return (temporal.test(c.type) || temporal.test(expected.type)) &&
          c.type.toLowerCase()!==expected.type.toLowerCase();
      })) throw Error(changed);
      stamp=snapshot.identity+snapshot.revision;
    },abort);
    abort.throwIfAborted();
    if (!stamp) throw Error(changed);
    return stamp;
  }
  try {
    const a=await read(0,signal),b=await read(1,signal);
    if (a.slice(0,64)===b.slice(0,64)) return disabled('两端指向同一张表。');
    const servers=await postmasters(signal);
    return {sync:{production},async recheck(abort){
      try {
        if (registry.getSession(right.connectionId)!==dest || dest.config.readOnly ||
            isProduction(dest.config,right.database)!==production ||
            registry.getSqlAdapter(left.connectionId)!==src || registry.getSqlAdapter(right.connectionId)!==dst ||
            a!==await read(0,abort) || b!==await read(1,abort) ||
            servers!==await postmasters(abort)) throw Error(changed);
      } catch {
        abort.throwIfAborted();
        throw new ComparisonError(changed);
      }
    }};
  } catch {
    signal.throwIfAborted();
    return disabled('无法验证两端基表身份，请检查权限、表类型及未提交事务。');
  }
}
