import type { SqlBatch } from '@host/sdk/adapter';
import type { ColumnMeta } from '@host/src/shared/types/database';
import { TransferConflict, type ObserveTransfer } from './transferReview';

type Row = SqlBatch[number];
type Link = {
  parent:ColumnMeta[];
  child:ColumnMeta[];
  owners:Map<string,number>;
  references:(string|undefined)[];
};

// Indexes refer to mapped rows in source order, followed by any existing
// ancestors. Only the former can ever appear in the execution permutation.
export class TransferTree {
  private links:Link[]=[];
  private changed=new Set<string>();
  private rows=0;
  private existing=0;
  readonly projection:Set<ColumnMeta>;

  constructor(private table:string,private primary:ColumnMeta[],
    private tuple:(row:Row,columns:ColumnMeta[])=>string|undefined) {
    this.projection=new Set(primary);
  }

  link(child:ColumnMeta[],parent:ColumnMeta[]) {
    for (const column of [...child,...parent]) this.projection.add(column);
    this.links.push({child,parent,owners:new Map(),references:[]});
  }

  private index(row:Row,id:number) {
    if ((id+1)*this.links.length>1_000_000)
      throw new TransferConflict('自引用关系超过 100 万条，请缩小传输范围。');
    for (const link of this.links) {
      const key=this.tuple(row,link.parent);
      if (key) {
        if (link.owners.has(key)) throw new TransferConflict('自引用父键不唯一，无法确定写入顺序。');
        link.owners.set(key,id);
      }
      link.references[id]=this.tuple(row,link.child);
    }
  }

  observe:ObserveTransfer=(row,{action,before})=>{
    const id=this.rows++;
    if (this.rows*this.links.length>1_000_000)
      throw new TransferConflict('自引用关系超过 100 万条，请缩小传输范围。');
    if (action!=='insert' && action!=='update') return;
    // A skipped row supplies its actual stored values, never its source values.
    // Replace a changed row's old edges when traversing the destination below.
    if (action==='update') {
      // Renaming a folder with an omitted parent field does not move it.
      // Every row shares the same projection; a missing link is never valid
      // for a new node or for a change to its referenced key.
      if (before && this.links.every(link=>link.child.every(c=>!Object.hasOwn(row,c.name)) &&
          link.parent.every(c=>row[c.name]===before[c.name]))) return;
      const key=this.tuple(row,this.primary);
      if (!key || !before || this.tuple(before,this.primary)!==key)
        throw new TransferConflict('无法核实自引用表主键。');
      this.changed.add(key);
    }
    this.index(row,id);
  };

  include(row:Row) {
    const key=this.tuple(row,this.primary);
    if (!key) throw new TransferConflict('无法核实已有自引用表主键。');
    if (!this.changed.has(key)) this.index(row,this.rows+this.existing++);
  }

  // Iterative postorder avoids recursion limits on deep folders. Traverse
  // existing rows only when a pending write actually depends on them.
  order() {
    const state=new Uint8Array(this.rows+this.existing);
    const result:number[]=[];
    const stack:{id:number;link:number}[]=[];
    const visit=(id:number)=>{state[id]=1;stack.push({id,link:0});};
    for (let root=0;root<this.rows;root++) {
      if (state[root]) continue;
      visit(root);
      while (stack.length) {
        const frame=stack[stack.length-1];
        if (frame.link===this.links.length) {
          state[frame.id]=2;
          if (frame.id<this.rows) result.push(frame.id);
          stack.pop();
          continue;
        }
        const link=this.links[frame.link++];
        const ref=link.references[frame.id];
        if (ref===undefined) continue;
        const parent=link.owners.get(ref);
        if (parent===undefined)
          throw new TransferConflict('目标表「'+this.table+'」的已有祖先缺少父键，请检查父行。');
        if (state[parent]===1)
          throw new TransferConflict('目标表「'+this.table+'」存在自引用循环，请核对父行关系。');
        if (!state[parent]) visit(parent);
      }
    }
    return result;
  }
}
