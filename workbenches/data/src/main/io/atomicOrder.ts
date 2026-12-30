import { createHash } from 'node:crypto';
import type { SqlBatch } from '@host/sdk/adapter';
import type { TransferTable, TransferDecision, TransferBatchPreview } from '@host/src/shared/types/transfer';
import { TransferConflict, decisionDigest } from './transferReview';

type Link={owners:Map<string,number>; references:Map<number,string>};
const limit='整批事务合计最多 10 万行、100 万个映射值、32 MiB，请缩小范围。';
const linksLimit='整批事务的父键引用超过 100 万条，请缩小范围。';

// A vertex is a mapped input row, never a database identifier. The graph and
// row buffers live for one pass. Preview keeps only the schedule's fingerprint.
export class AtomicRows {
  private links:Link[]=[];
  private vertices:{table:number;row:number}[]=[];
  private positions:number[];
  private bytes=0;
  private cells=0;
  private linksUsed=0;
  readonly input:{rows:SqlBatch;before:string[]}[];

  constructor(private tables:TransferTable[],private retain:boolean) {
    this.positions=tables.map(()=>0);
    this.input=tables.map(()=>({rows:[],before:[]}));
  }

  begin(table:number,row:SqlBatch[number],decision:TransferDecision) {
    this.bytes+=Buffer.byteLength(JSON.stringify(row))+1;
    this.cells+=Object.keys(row).length;
    if (this.bytes>32*1024*1024 || this.cells>1_000_000 || this.vertices.length>=100_000)
      throw new TransferConflict(limit);
    this.vertices.push({table,row:this.positions[table]++});
    if (this.retain) {
      this.input[table].rows.push(row);
      this.input[table].before.push(decisionDigest(row,decision));
    }
  }

  // One map per FK, so composite keys shared across two constraints cannot
  // supply each other. External or unchanged parents already exist on disk.
  link() {
    const link:Link={owners:new Map(),references:new Map()};
    this.links.push(link);
    return {
      need:(key:string)=>{
        if (++this.linksUsed>1_000_000) throw new TransferConflict(linksLimit);
        link.references.set(this.vertices.length-1,key);
      },
      offer:(key:string)=>{
        if (link.owners.has(key)) throw new TransferConflict('多行提供了同一个父键，请核对目标唯一约束。');
        link.owners.set(key,this.vertices.length-1);
      },
    };
  }

  schedule() {
    const incoming=new Uint32Array(this.vertices.length);
    const children=new Map<number,number[]>();
    for (const {owners,references} of this.links) for (const [child,key] of references) {
      const parent=owners.get(key);
      if (parent===undefined) continue;
      incoming[child]++;
      let list=children.get(parent);
      if (!list) children.set(parent,list=[]);
      list.push(child);
    }
    // Keep draining one ready table to reduce round trips. Use a cursor,
    // not shift(), so a deep dependency chain and a wide layer are both linear.
    const ready=this.tables.map(():number[]=>[]);
    const offsets=ready.map(()=>0);
    const enqueue=(id:number)=>ready[this.vertices[id].table].push(id);
    incoming.forEach((n,id)=>{ if (!n) enqueue(id); });
    const order=ready.map(():number[]=>[]);
    const segments:{table:number;start:number;rows:number}[]=[];
    let done=0;
    while (done<this.vertices.length) {
      const table=ready.findIndex((q,i)=>offsets[i]<q.length);
      if (table<0) throw new TransferConflict('新增或更新的行之间存在循环等待，无法在保持外键约束时完成整批写入。请核对父行。');
      const queue=ready[table],rows=order[table],start=rows.length;
      while (offsets[table]<queue.length) {
        const id=queue[offsets[table]++];
        rows.push(this.vertices[id].row);
        done++;
        const next=children.get(id);
        if (next) for (const child of next) if (!--incoming[child]) enqueue(child);
      }
      segments.push({table,start,rows:rows.length-start});
    }
    const preview:NonNullable<TransferBatchPreview['atomic']>={segments:segments.length,
      first:segments.slice(0,8).map(({table,rows})=>({table:this.tables[table].table,rows}))};
    const digest=createHash('sha256').update(JSON.stringify([order,segments])).digest('hex');
    return {preview,digest,segments,order};
  }
}
