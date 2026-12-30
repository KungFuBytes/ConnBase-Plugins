import { createHash, randomUUID } from 'node:crypto';
import type {
  TransferCheck, TransferItem, TransferRecovery, TransferRecoveryRef, TransferRecoveryRequest,
} from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import type { AppStore } from '@host/src/main/storage/appStore';
import type { StoredTransferRecovery } from '@host/src/main/storage/transferRecovery';
import type { TransferProof } from './transfer';

type Store = Pick<AppStore,'connectionRevision'|'listTransferRecoveries'|
  'saveTransferRecovery'|'removeTransferRecovery'>;
const hash=(value:string)=>createHash('sha256').update(value).digest('hex');
const stale='传输记录已变化或正在执行，请刷新后重新选择。';
const changed='连接配置、连接器或目标权限已变化，请核对两端后重新选择传输范围。';
const incompatible='待传输表的结构或映射已变化，请回查目标表后新建传输。';
const failed='无法保存传输进度，已停止后续写入。请核对本机工作区和目标表。';
export class RecoveryError extends Error {}

function itemOf({req:{mode,source,target,mapping,filter}}:TransferProof):TransferItem {
  if (filter!==undefined) throw new RecoveryError('带筛选的批次不能保存到本机。');
  return {mode,source,target,mapping};
}
function pending(record:StoredTransferRecovery) {
  const entries=record.entries.filter(entry=>entry.status==='not-run');
  if (!entries.length) throw new RecoveryError('没有未执行的表。请人工核对其余结果。');
  return entries;
}
function match(record:StoredTransferRecovery,proofs:TransferProof[]) {
  const remaining=pending(record);
  // A fresh FK scan may reorder the remaining tables.
  if (proofs.length!==remaining.length || proofs.some(proof=>{
    const item=itemOf(proof);
    const entry=remaining.find(e=>e.item.target.table===item.target.table);
    return !entry || entry.signature!==hash(proof.signature) ||
      JSON.stringify(item)!==JSON.stringify(entry.item);
  })) throw new RecoveryError(incompatible);
}

export class TransferRecoveries {
  private active=new Set<string>();
  constructor(private store:Store,private registry:ConnectionRegistry) {}

  private binding({source,target}:TransferItem) {
    try {
      const parts=[source,target].map(({connectionId},index)=>{
        const {config,driver,jump}=this.registry.getSession(connectionId);
        if ((index && config.readOnly) || !driver) throw Error();
        return [this.store.connectionRevision(connectionId),driver,jump];
      });
      return hash(JSON.stringify(parts));
    } catch {throw new RecoveryError(changed);}
  }

  private get({id,revision}:TransferRecoveryRef,open=true) {
    const record=this.store.listTransferRecoveries().find(r=>r.id===id && r.revision===revision);
    if (!record || this.active.has(id)) throw new RecoveryError(stale);
    if (open && record.binding!==this.binding(record.entries[0].item)) throw new RecoveryError(changed);
    return record;
  }

  manage(req:TransferRecoveryRequest):TransferRecovery[] {
    const view=({id,revision,updatedAt,entries}:StoredTransferRecovery)=>({
      id,revision,updatedAt,active:this.active.has(id),entries:entries.map(({item,status})=>({item,status})),
    });
    if (req?.action==='open' || req?.action==='remove') {
      if (Object.keys(req).some(key=>!['action','id','revision'].includes(key))) throw new RecoveryError(stale);
      const record=this.get(req,req.action==='open');
      if (req.action==='open') {
        pending(record);
        return [view(record)];
      }
      this.store.removeTransferRecovery(record.id,record.revision);
    } else if (req?.action!=='list' || Object.keys(req).length!==1) throw new RecoveryError(stale);
    return this.store.listTransferRecoveries().map(view);
  }

  items(ref:TransferRecoveryRef) {
    return pending(this.get(ref)).map(entry=>entry.item);
  }
  verify(ref:TransferRecoveryRef,proofs:TransferProof[]) {
    match(this.get(ref),proofs);
  }

  start(proofs:TransferProof[],ref?:TransferRecoveryRef) {
    // Before persisting a binding or prompting for production approval, make
    // sure both live sessions still own the approved preview.
    try {
      for (const {req,source,target} of proofs) {
        if (source!==this.registry.getSqlAdapter(req.source.connectionId) ||
            target!==this.registry.getSqlAdapter(req.target.connectionId)) throw Error();
      }
    } catch {throw new RecoveryError(changed);}
    let record:StoredTransferRecovery;
    if (ref) {
      record=this.get(ref);
      match(record,proofs);
    } else {
      const entries=proofs.map(p=>({item:itemOf(p),signature:hash(p.signature),status:'not-run' as const}));
      record={id:randomUUID(),revision:randomUUID(),updatedAt:new Date().toISOString(),
        binding:this.binding(entries[0].item),entries};
      try {this.store.saveTransferRecovery(record);}
      catch {throw new RecoveryError('无法保存传输计划，请检查工作区、记录大小和数量（最多 20 条）。');}
    }

    // Lock across approvals as well as writes. A second preview never holds a write lease.
    const {id,revision:initialRevision}=record;
    this.active.add(id);
    let complete=false;
    return {
      release:()=>{this.active.delete(id);},
      discardNew:()=>{
        // Only discard an untouched draft. Never remove a resumed batch or
        // a record whose first write-ahead marker was already saved.
        if (!ref) this.store.removeTransferRecovery(id,initialRevision);
      },
      ref:():TransferRecoveryRef|undefined=>complete?undefined:{id,revision:record.revision},
      mark:(proof:TransferProof,status:TransferCheck['status'])=>{
        const entry=record.entries.find(e=>e.item.target.table===proof.req.target.table);
        if (!entry || complete) throw new RecoveryError(stale);
        if (status==='unknown' && entry.status==='not-run' && record.binding!==this.binding(entry.item))
          throw new RecoveryError(changed);
        if (entry.status===status) return;
        const previous=record.revision;
        entry.status=status;
        try {
          if (record.entries.every(e=>e.status==='committed')) {
            this.store.removeTransferRecovery(id,previous);
            complete=true;
          } else {
            record.revision=randomUUID();
            record.updatedAt=new Date().toISOString();
            this.store.saveTransferRecovery(record,previous);
          }
        } catch {throw new RecoveryError(failed);}
      },
    };
  }
}
