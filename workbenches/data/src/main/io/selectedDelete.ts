import {createHmac,randomBytes,randomUUID} from 'node:crypto';
import type {SqlBatch} from '@host/sdk/adapter';
import {comparisonRightName,differenceTypes,syncSelectionLimit,type ComparedRow,type LargeComparisonRequest,
  type LargeComparisonResult} from '@host/src/shared/types/rowComparison';
import type {TransferTable} from '@host/src/shared/types/transfer';
import {ComparisonError,rowId} from '@host/src/shared/utils/comparisonRows';
import {comparisonKeyCodec} from '@host/src/shared/utils/comparisonConversion';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import {ProductionDeclined} from '@host/src/main/ipc/production';
import {assertAbsent} from './comparisonKeys';
import type {IoJob} from '@host/src/main/io/jobs';
import type {ApproveKeyExchange,ComparisonData} from './largeComparison';
import type {ApproveSelection} from './selectedSync';

type Plan={selected:string[];approval:string;expiresAt:number};
type Request=Extract<LargeComparisonRequest,{action:'deletePreview'|'deleteApply'}>;
const invalid='请重新勾选右方独有记录，每次最多 500 行、8 MiB。';
const changed='未能核对右方表身份、外键或整行原值，请重新对比。';
const stale='删除确认已失效、表名或行数不符，请重新对比。';
const pending='无法确认删除提交结果，请核实目标表，勿直接重试。';
function requireValid(ok:unknown,reason=invalid):asserts ok {
  if(!ok) throw new ComparisonError(reason);
}
const target=({database,schema,table}:TransferTable,keys:string[],fields:string[])=>({database,schema,table,keys,fields});
export async function captureDeletion(registry:ConnectionRegistry,left:TransferTable,right:TransferTable,
  keys:string[],fields:string[],disabled:string|undefined,signal:AbortSignal):Promise<{identity?:string;disabled?:string}> {
  if(disabled) return {disabled};
  const remove=registry.getSqlAdapter(right.connectionId).capabilities?.['sql.verified-delete'];
  if(typeof remove!=='function' || typeof registry.getSqlAdapter(left.connectionId).capabilities?.['sql.bound-query']!=='function') {
    return {disabled:'连接器无法核对原值或确认左方缺少所选主键。'};
  }
  try {
    const identity=await remove({...target(right,keys,fields),action:'inspect'},async()=>{throw Error(changed)},signal);
    requireValid(typeof identity==='string' && /^[a-f0-9]{64}$/.test(identity));
    return {identity};
  } catch {
    signal.throwIfAborted();
    return {disabled:'仅支持可核实表身份、全部列、无触发器且无入站或出站外键的独立表。'};
  }
}

export class SelectedDelete {
  private readonly secret=randomBytes(32);
  private plan?:Plan;
  constructor(private data:ComparisonData,private registry:ConnectionRegistry,
    private approve?:ApproveSelection,private exchange?:ApproveKeyExchange) {}
  invalidate(){this.plan=undefined}
  id(row:ComparedRow) {
    if(!this.data.deleteIdentity || row.status!=='right') return null;
    return createHmac('sha256',this.secret).update('delete').update(rowId(row.key,this.data.summary.keys)).digest('hex');
  }

  // Only resolve handles issued by this report. Neither original values nor predicates come from the renderer.
  private async resolve(ids:string[],fields:string[],keys:string[],check:()=>void) {
    requireValid(Array.isArray(ids) && ids.length && ids.length<=syncSelectionLimit &&
      Object.keys(ids).length===ids.length && Array.from(ids).every(id=>typeof id==='string' && /^[a-f0-9]{64}$/.test(id)));
    const wanted=new Set(ids),found=new Map<string,ComparedRow>();
    requireValid(wanted.size===ids.length);
    let bytes=0;
    for await(const rows of this.data.spool.blocks(differenceTypes.indexOf('right'))) {
      check();
      for(const item of rows) {
        const id=this.id(item);
        if(!id || !wanted.has(id)) continue;
        const {right}=item;
        requireValid(right && !item.left && !found.has(id) && fields.length===Object.keys(right).length &&
          fields.every(f=>Object.hasOwn(right,f)) && keys.every((k,i)=>right[k]!=null && right[k]===item.key[this.data.summary.keys[i]]));
        bytes+=Buffer.byteLength(JSON.stringify(right));
        requireValid(bytes<=8*1024*1024);
        found.set(id,item);
      }
    }
    requireValid(found.size===ids.length);
    return ids.map(id=>found.get(id)!);
  }

  async run(req:Request,job:IoJob,check:()=>void):Promise<LargeComparisonResult> {
    const last=this.plan;
    this.invalidate();
    let committing=false;
    try {
      check();
      const {summary,left,right,scope,deleteIdentity}=this.data;
      requireValid(deleteIdentity && summary.deletion && !summary.deletion.disabled && !scope.sync.disabled &&
        !this.data.identities && summary.match.kind==='primary' && summary.mapping.kind!=='partial' && !summary.excluded.length,changed);
      const remove=this.registry.getSqlAdapter(right.connectionId).capabilities?.['sql.verified-delete'];
      requireValid(typeof remove==='function',changed);
      const {production}=scope.sync;
      const allowed=['action','requestId','token',...(req.action==='deletePreview'?['selected']:['approval','confirmTable','confirmRows'])];
      requireValid(Object.keys(req).every(k=>allowed.includes(k)));
      const verify=()=>{
        check();
        if(req.action==='deleteApply') requireValid(last && last.expiresAt>Date.now(),stale);
      };
      let selected:string[];
      if(req.action==='deleteApply') {
        verify();
        requireValid(last && req.approval===last.approval && req.confirmTable===right.table &&
          req.confirmRows===last.selected.length,stale);
        selected=last.selected;
        const approved=await this.approve?.(right,{insert:0,update:0,delete:selected.length});
        verify();
        requireValid(!production || approved===true,'生产环境删除未确认。');
      } else selected=req.selected;
      const map=(f:string)=>comparisonRightName(summary.mapping,f);
      const keys=summary.keys.map(map);
      const fields=[...keys,...summary.fields.map(map),...summary.ignored.map(map)];
      const chosen=await this.resolve(selected,fields,keys,verify);
      const rows:SqlBatch=chosen.map(row=>row.right!);
      verify();
      const cross=left.connectionId!==right.connectionId;
      if(cross && req.action==='deletePreview') {
        requireValid(await this.exchange?.(left,right,[...summary.keys],'delete')===true,'未授权跨连接核对主键，没有删除。');
        verify();
      }
      const codec=comparisonKeyCodec(summary.mapping,summary.keys);
      const sourceKeys=chosen.map(row=>codec.opposite(row.key,'right'));
      const absent=async()=>{
        try {
          await assertAbsent(this.registry,left,summary.keys,sourceKeys,job.signal,verify);
        } catch {
          verify();
          throw new ComparisonError('左方已存在所选主键或无法确认缺失，已停止删除。');
        }
        verify();
      };
      await scope.recheck(job.signal);
      verify();
      await absent();
      await scope.recheck(job.signal);
      verify();
      const apply=req.action==='deleteApply';
      job.progress(apply?'write':'preview',0,rows.length);
      const result=await remove({...target(right,keys,fields),action:apply?'apply':'preview',expected:deleteIdentity,
        rows:structuredClone(rows)},async()=>{
        requireValid(apply && !committing,changed);
        verify();
        // SQLite owns an exclusive copy of the whole file. Re-entering it would deadlock.
        if(cross || this.registry.getSession(right.connectionId).config.type!=='sqlite') await absent();
        verify();
        job.progress('commit',rows.length,rows.length);
        committing=true;
      },job.signal);
      requireValid(result===deleteIdentity && committing===apply,apply?pending:changed);
      if(apply) return {kind:'deleted',deleted:rows.length};
      verify();
      const approval=randomUUID(),expiresAt=Date.now()+300_000;
      this.plan={approval,expiresAt,selected:[...selected]};
      return {kind:'deletePreview',approval,expiresAt,production,rows:rows.map((original,i)=>({id:selected[i],original}))};
    } catch(error) {
      if(committing || (error instanceof Error && error.message.startsWith('提交结果未知'))) throw new ComparisonError(pending);
      job.signal.throwIfAborted();
      if(error instanceof ComparisonError) throw error;
      if(error instanceof ProductionDeclined) throw new ComparisonError('已取消生产环境删除。');
      throw new ComparisonError(changed);
    }
  }
}
