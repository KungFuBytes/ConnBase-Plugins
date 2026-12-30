import type { TableStructure } from '@host/src/shared/types/database';
import { quoteIdent } from '@host/src/shared/utils/sqlUtils';
import { TransferConflict } from './transferReview';

const invalid='无法核实目标表外键信息，请检查表结构和读取权限。';
const identifier=(value:unknown):value is string=>
  typeof value==='string' && !!value && value.length<=1024 && !/[\0\uFFFD]/u.test(value);
// SQLite resolves ASCII case-insensitively, including names in REFERENCES clauses.
export const ascii=(name:string)=>name.replace(/[A-Z]/g,c=>c.toLowerCase());

export function targetRelations(type:string,structure:TableStructure) {
  if (type!=='mysql' && type!=='postgresql' && type!=='sqlite') throw new TransferConflict(invalid);
  const {database,schema,table,columns,foreignKeys}=structure;
  const scope=type==='mysql'?database:type==='sqlite'?'main':schema;
  if (!identifier(scope) || !Array.isArray(foreignKeys)) throw new TransferConflict(invalid);
  const names=new Set(columns.map(c=>type==='sqlite'?ascii(c.name):c.name));
  const parents=new Map<string,{scope:string;table:string}>();
  const rows:string[]=[];
  for (const fk of foreignKeys) {
    if (!fk || !identifier(fk.name) || !identifier(fk.column) ||
        !names.has(type==='sqlite'?ascii(fk.column):fk.column) || !identifier(fk.referencedTable) ||
        !(identifier(fk.referencedColumn) || (type==='sqlite' && fk.referencedColumn==='')) ||
        (type==='sqlite'?fk.referencedSchema!==undefined:!identifier(fk.referencedSchema)) ||
        (fk.onUpdate!==undefined && !identifier(fk.onUpdate)) || (fk.onDelete!==undefined && !identifier(fk.onDelete))) {
      throw new TransferConflict(invalid);
    }
    // SQLite's PRAGMA omits the schema and returns an empty referencedColumn for an implicit PK.
    const namespace=type==='sqlite'?'main':fk.referencedSchema!;
    const name=fk.referencedTable;
    const parent={scope:namespace,table:name};
    parents.set(JSON.stringify([namespace,type==='sqlite'?ascii(name):name]),parent);
    rows.push(JSON.stringify([fk.name,fk.column,namespace,name,fk.referencedColumn,fk.onUpdate,fk.onDelete]));
  }
  // MySQL does not guarantee KEY_COLUMN_USAGE row order. Bind the full set of
  // reported edges, including composite columns, even when they share a parent.
  // SQLite reports implicit parent columns in the order of the parent PK.
  // Preserve both orders so swapping two columns invalidates a pending preview.
  const signature=JSON.stringify([type,database,schema,table,columns,type==='sqlite'?rows:rows.sort(),
    type==='sqlite'?structure.indexes?.filter(i=>i.primary).map(i=>i.columns):undefined]);
  const selfReference=parents.has(JSON.stringify([scope,type==='sqlite'?ascii(table):table]));
  return {signature,type:type as 'sqlite'|'mysql'|'postgresql',scope,table,selfReference,parents:[...parents.values()]};
}

export type TargetRelations=ReturnType<typeof targetRelations>;

export function transferGraph(targets:TargetRelations[]) {
  const nodes=targets.map(({type,table,parents},index)=>{
    const internal=new Set<number>(),externalParents=new Set<string>();
    for (const ref of parents) {
      const parent=targets.findIndex(t=>t.scope===ref.scope &&
        (type==='sqlite'?ascii(t.table)===ascii(ref.table):t.table===ref.table));
      if (parent>=0) {
        // Self references are ordered within this table, never as a table dependency.
        if (parent!==index) internal.add(parent);
      } else {
        // The server may or may not fold MySQL identifiers. Never guess that a
        // case-only mismatch denotes a different table outside this batch.
        if (type==='mysql' && targets.some(t=>t.scope.toLowerCase()===ref.scope.toLowerCase() &&
            t.table.toLowerCase()===ref.table.toLowerCase()))
          throw new TransferConflict('无法核实 MySQL 外键引用的大小写，请使用目录中的实际库名和表名。');
        externalParents.add(quoteIdent(ref.scope,type)+'.'+quoteIdent(ref.table,type));
      }
    }
    return {index,targetTable:table,internal,externalParents:[...externalParents].sort()};
  });
  // At most eight tables. Only relax edges whose parent can reach the child.
  // An ordinary parent-first transfer keeps its order even for empty references.
  const reachable=nodes.map(n=>new Set(n.internal));
  for (const {index} of nodes) for (const path of reachable) {
    if (path.has(index)) for (const parent of reachable[index]) path.add(parent);
  }
  return {nodes,reachable};
}

export interface ParentEvidence {
  child:number; parent:number; needsWrite:boolean; removed:boolean;
}

export function transferOrder(graph:ReturnType<typeof transferGraph>,evidence:ParentEvidence[],atomic=false) {
  const {nodes,reachable}=graph;
  const pending=nodes.map(({index,targetTable,internal,externalParents})=>{
    const dependsOn:string[]=[],satisfiedParents:string[]=[];
    for (const parent of internal) {
      const table=nodes[parent].targetTable;
      if (reachable[parent].has(index)) {
        const keys=evidence.filter(e=>e.child===index && e.parent===parent);
        if (!keys.length) throw new TransferConflict(invalid);
        // Removing a referenced unique key may need the *child* to be updated
        // first or cascade into a later table. The insertion graph cannot prove that safe.
        if (keys.some(k=>k.removed))
          throw new TransferConflict('互相引用的表不能在同一批次修改被引用的父键，请分步核对。');
        if (keys.every(k=>!k.needsWrite)) {
          satisfiedParents.push(table);
          continue;
        }
      }
      dependsOn.push(table);
    }
    return {index,targetTable,dependsOn:dependsOn.sort(),satisfiedParents:satisfiedParents.sort(),externalParents};
  });
  // An atomic batch schedules the individual rows, not whole tables.
  if (atomic) return pending;
  const resolved=new Set<string>();
  const order:typeof pending=[];
  while (pending.length) {
    const i=pending.findIndex(t=>t.dependsOn.every(name=>resolved.has(name)));
    if (i===-1) throw new TransferConflict('本次写入存在跨表循环依赖，无法逐表提交。请分批传输并核对父记录。涉及的表有 '+
      pending.map(t=>t.targetTable).join('、')+'。');
    const [next]=pending.splice(i,1);
    resolved.add(next.targetTable);
    order.push(next);
  }
  return order;
}

// Bind execution order and relaxed edges, never row values, to the host's approval.
export function dependencySignature(order:ReturnType<typeof transferOrder>) {
  return JSON.stringify(order.map(t=>[t.targetTable,t.dependsOn,t.satisfiedParents,t.externalParents]));
}
