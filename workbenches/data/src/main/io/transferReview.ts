import { createHash } from 'node:crypto';
import type { SqlBatch, SqlPush } from '@host/sdk/adapter';
import type { TransferCounts, TransferDecision, TransferMode } from '@host/src/shared/types/transfer';

export class TransferConflict extends Error {}

// Native constraint errors may include credentials, column names or row data.
export function constraintHint(code:unknown,message:string) {
  if (code==='23505' || code==='ER_DUP_ENTRY' || message.startsWith('UNIQUE constraint failed:'))
    return '拟写记录违反目标表的唯一约束。请核对主键、唯一列及排序规则后重新预览。';
  if (code==='23502' || code==='ER_BAD_NULL_ERROR' || message.startsWith('NOT NULL constraint failed:'))
    return '拟写记录违反目标表的非空约束。请核对空值和字段映射后重新预览。';
  if (code==='23514' || code==='ER_CHECK_CONSTRAINT_VIOLATED' || message.startsWith('CHECK constraint failed:'))
    return '拟写记录违反目标表的 CHECK 约束。请核对字段取值范围后重新预览。';
}
export type ObserveTransfer = (row:SqlBatch[number],decision:TransferDecision)=>void;
/** Created afresh after approval. Never accepted over IPC or kept in a preview. */
export type TransferRowPlan = {order:number[];before:string[]};

export function decisionDigest(row:SqlBatch[number],{action,before}:TransferDecision) {
  return createHash('sha256').update(JSON.stringify([
    action,before===null?null:Object.keys(row).map(field=>before[field]),
  ])).digest('base64');
}

const invalid = '目标连接器未按约定核对主键和原值。';
const same = (a:unknown,b:unknown) => a===null || b===null ? a===b : String(a)===String(b);
function scalar(v:unknown) {
  return v===null || typeof v==='boolean' || (typeof v==='string' && !v.includes('\0')) ||
    (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v)));
}

export function transferMode(value: unknown): asserts value is TransferMode {
  if (value!=='append' && value!=='skip' && value!=='update' && value!=='upsert') {
    throw new TransferConflict('请明确选择传输策略。');
  }
}

export const written = (counts:TransferCounts) => counts.insert+counts.update;

// Saved plans contain only per-batch digests. Before-images never go into receipts or retry tokens.
export class TransferReview {
  readonly counts:TransferCounts = {insert:0,update:0,skip:0,unchanged:0};
  readonly sample:SqlBatch = [];
  readonly decisions:TransferDecision[] = [];
  readonly digests:string[] = [];
  private pending?: SqlBatch;
  private sampleSize = 0;
  private position = 0;

  constructor(private mode:TransferMode, private keys:string[], private fields:string[],
    private expected?:readonly string[], private observeRow?:ObserveTransfer, private ordered?:TransferRowPlan) {}

  private note(row:SqlBatch[number], entry:TransferDecision) {
    this.counts[entry.action]++;
    this.observeRow?.(row,entry);
    if (this.expected || this.sample.length>=5) return;
    this.sampleSize+=Buffer.byteLength(JSON.stringify([row,entry]),'utf8');
    if (this.sampleSize>4*1024*1024) throw new TransferConflict('预览样本超过 4 MiB，请缩小范围。');
    this.sample.push(structuredClone(row));
    this.decisions.push(structuredClone(entry));
  }

  async batch(rows:SqlBatch,push?:SqlPush) {
    if (this.mode==='append') {
      for(const row of rows) this.note(row,{action:'insert',before:null});
      if (push) await push(rows);
      return;
    }
    if (!push || this.pending) throw new TransferConflict(invalid);
    this.pending=rows;
    await push(rows);
    if (this.pending) throw new TransferConflict(invalid);
  }

  // Called under the target transaction's row locks during apply. A mismatch aborts
  // before that batch can write. Earlier batches remain uncommitted until produce returns.
  observe = async (entries:TransferDecision[]) => {
    const rows=this.pending;
    if (!rows || !Array.isArray(entries) || rows.length!==entries.length) throw new TransferConflict(invalid);
    const hash=createHash('sha256');
    for (const [i,row] of rows.entries()) {
      const entry=entries[i];
      if (!entry || !Object.hasOwn(entry,'before')) throw new TransferConflict(invalid);
      const {before,action}=entry;
      if (before!==null && (!before || typeof before!=='object' || Array.isArray(before) ||
          Object.keys(before).length!==this.fields.length ||
          this.fields.some(f=>!Object.hasOwn(before,f) || !scalar(before[f])) ||
          this.keys.some(k=>!same(row[k],before[k])))) throw new TransferConflict(invalid);
      const expected=before===null ? (this.mode==='update'?'skip':'insert') : this.mode==='skip'?'skip':
        this.fields.every(f=>same(row[f],before[f]))?'unchanged':'update';
      if (action!==expected) throw new TransferConflict(invalid);
      // Self-referencing writes can cross source batch boundaries. Prove each
      // locked before-image against its original position before any mutation.
      if (this.ordered && this.ordered.before[this.ordered.order[this.position++]]!==decisionDigest(row,entry))
        throw new TransferConflict('目标数据已变化，请重新预览。');
      this.note(row,{before,action});
      hash.update(JSON.stringify([action,before===null?null:this.fields.map(f=>before[f])])+'\n');
    }
    const digest=hash.digest('hex');
    if (!this.ordered && this.expected && this.expected[this.digests.length]!==digest)
      throw new TransferConflict('目标数据已变化，请重新预览。');
    this.digests.push(digest);
    this.pending=undefined;
  };

  finish(total:number) {
    if (this.pending || (!this.ordered && this.expected && this.digests.length!==this.expected.length) ||
        (this.ordered && this.mode!=='append' && (this.position!==total || this.ordered.before.length!==total)) ||
        Object.values(this.counts).reduce((a,b)=>a+b,0)!==total) throw new TransferConflict(invalid);
  }
}
