import { createHash } from 'node:crypto';
import type { SqlAdapter, SqlBatch } from '@host/sdk/adapter';
import type { ColumnMeta, ForeignKeyMeta, TableStructure } from '@host/src/shared/types/database';
import type { TransferTable } from '@host/src/shared/types/transfer';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { checkSqliteSource } from '@host/src/main/io/sqliteComparison';
import { tableReader } from './tableReader';
import { ascii, targetRelations, transferGraph, transferOrder, type ParentEvidence, type TargetRelations } from './transferOrder';
import { TransferConflict, type ObserveTransfer } from './transferReview';
import { TransferTree } from './transferTree';
import type { AtomicRows } from './atomicOrder';

const invalid='无法核实目标外键与父键，请检查表结构、字段映射和读取权限。';
const drift='无法确认目标表结构和外键与预检一致，请刷新后重新预检。';
const reject=():never=>{ throw new TransferConflict(invalid); };
type Row=SqlBatch[number];
type Parent={address:TransferTable; structure:TableStructure; index:number};

async function catalogValue(adapter:SqlAdapter,table:TransferTable,signal:AbortSignal,sql:string,params:string[]) {
  const read=adapter.capabilities?.['sql.bound-query'];
  if (!read) return reject();
  const result=await read(sql,params,table.database,signal);
  const set=result.results[0];
  if (result.hasError || result.results.length!==1 || set.error || set.cancelled ||
      set.rowCount!==1 || set.rows.length!==1 || typeof set.rows[0].v!=='string') return reject();
  return set.rows[0].v;
}

function parentColumns(keys:ForeignKeyMeta[],structure:TableStructure) {
  const names=keys.map(k=>k.referencedColumn);
  if (names.every(Boolean)) return names;
  // SQLite REFERENCES parent without a column list follows PK ordinal,
  // which can be different from CREATE TABLE column order.
  const primary=structure.columns.filter(c=>c.primaryKey).map(c=>c.name);
  const ordered=primary.length===1?primary:structure.indexes.find(i=>i.primary)?.columns;
  if (names.some(Boolean) || !ordered || ordered.length!==keys.length ||
      primary.length!==keys.length || !primary.every(c=>ordered.includes(c))) return reject();
  return ordered;
}

function tuple(row:Row,columns:ColumnMeta[],update=false,partialNull?:()=>void) {
  // Metadata can report a NULL default even on a generated column. An
  // omitted field in an INSERT is never proof of an actual NULL. Verified
  // merge rejects generated columns, so wholly untouched UPDATE keys stay put.
  if (update && columns.every(c=>!Object.hasOwn(row,c.name))) return;
  if (columns.some(c=>!Object.hasOwn(row,c.name))) throw new TransferConflict('请完整映射外键和对应父键，无法推断省略列的写入值。');
  const values=columns.map(c=>row[c.name]);
  if (values.includes(null)) {
    if (values.some(v=>v!==null)) partialNull?.();
    return;
  }
  if (!values.every(v=>typeof v==='boolean' || (typeof v==='string' && !/[\0\ufffd\ud800-\udfff]/u.test(v)) ||
      (typeof v==='number' && Number.isFinite(v) && (!Number.isInteger(v) || Number.isSafeInteger(v))))) return reject();
  return createHash('sha256').update(JSON.stringify(values)).digest('base64');
}

// Keep only typed tuple digests during this one scan. No row sets, values or
// lookup results are saved with the preview token, retry plan or exported report.
export async function inspectParents(registry:ConnectionRegistry,tables:TransferTable[],signal:AbortSignal,
  alive:()=>void,expected?:{target:object;relations:TargetRelations}[],atomic?:AtomicRows) {
  const {connectionId}=tables[0];
  const dst=registry.getSqlAdapter(connectionId);
  const {type}=registry.getSession(connectionId).config;
  const name=(s:string)=>type==='sqlite'?ascii(s):s;
  const check=()=>{
    signal.throwIfAborted();
    alive();
    if (registry.getSqlAdapter(connectionId)!==dst || registry.getSession(connectionId).config.type!==type) reject();
  };
  const inspect=async (t:TransferTable)=>{
    check();
    if (type==='sqlite') await checkSqliteSource(dst,t,signal);
    const s=await dst.getTableStructure(t.database,t.table,t.schema);
    check();
    if (s.database!==t.database || s.table!==t.table || s.schema!==(t.schema??(type==='postgresql'?'public':undefined)))
      return reject();
    return s;
  };
  const structures:TableStructure[]=[],relations:TargetRelations[]=[];
  for (const [i,t] of tables.entries()) {
    const s=await inspect(t);
    const ref=targetRelations(type,s);
    if (expected && (expected[i].target!==dst || expected[i].relations.signature!==ref.signature))
      throw new TransferConflict(drift);
    structures.push(s);
    relations.push(ref);
  }
  const graph=transferGraph(relations);
  const parents=new Map<string,Parent>();
  const locate=async (i:number,fk:ForeignKeyMeta)=>{
    const scope=fk.referencedSchema??'main';
    const id=JSON.stringify([scope,name(fk.referencedTable)]);
    const known=parents.get(id);
    if (known) return known;
    const index=relations.findIndex(t=>t.scope===scope && name(t.table)===name(fk.referencedTable));
    const address:TransferTable=index>=0?tables[index]:{
      connectionId,table:fk.referencedTable,database:type==='mysql'?scope:tables[i].database,
      ...(type==='postgresql' && {schema:scope}),
    };
    if (index<0 && type==='sqlite') {
      address.table=await catalogValue(dst,address,signal,
        "SELECT name AS v FROM main.sqlite_master WHERE type='table' AND name=? COLLATE NOCASE",[address.table]);
      if (ascii(address.table)!==ascii(fk.referencedTable)) return reject();
    }
    const parent={address,index,structure:index>=0?structures[index]:await inspect(address)};
    parents.set(id,parent);
    return parent;
  };
  const resolve=(s:TableStructure,names:string[])=>{
    const byName=new Map(s.columns.map(c=>[name(c.name),c]));
    if (byName.size!==s.columns.length || new Set(names.map(name)).size!==names.length) return reject();
    return names.map(n=>byName.get(name(n))??reject());
  };
  const handlers=tables.map(():ObserveTransfer[]=>[]);
  const checked=tables.map(()=>new Set<ColumnMeta>());
  const trees=structures.map((s,i)=>relations[i].selfReference?
    new TransferTree(s.table,s.columns.filter(c=>c.primaryKey),tuple):undefined);
  const counts=tables.map(()=>0);
  const needs:{child:number;constraint:string;parent:Parent;columns:ColumnMeta[];partial:boolean;
    required:Set<string>;offered:Set<string>;removed:Set<string>}[]=[];
  let size=0;
  const remember=(set:Set<string>,digest:string)=>{
    if (set.has(digest)) return;
    if (++size>1_000_000) throw new TransferConflict('父键核对超过 100 万个不同键值，请缩小范围。');
    set.add(digest);
  };
  for (const [i,s] of structures.entries()) {
    const tree=trees[i];
    if (tree) handlers[i].push(tree.observe);
    const constraints=new Map<string,ForeignKeyMeta[]>();
    for (const fk of s.foreignKeys) {
      const group=constraints.get(fk.name)??[];
      group.push(fk);
      constraints.set(fk.name,group);
    }
    for (const [constraint,keys] of constraints) {
      const [fk]=keys;
      if (keys.some(k=>k.referencedSchema!==fk.referencedSchema || name(k.referencedTable)!==name(fk.referencedTable)))
        return reject();
      const parent=await locate(i,fk);
      const local=resolve(s,keys.map(k=>k.column));
      const columns=resolve(parent.structure,parentColumns(keys,parent.structure));
      for (const c of local) checked[i].add(c);
      if (parent.index>=0) for (const c of columns) checked[parent.index].add(c);
      if (parent.index===i) tree!.link(local,columns);
      const required=new Set<string>(),offered=new Set<string>(),removed=new Set<string>();
      const link=parent.index>=0?atomic?.link():undefined;
      const need={child:i,constraint,parent,columns,partial:false,required,offered,removed};
      needs.push(need);
      handlers[i].push((row,{action})=>{
        if (action!=='update' && action!=='insert') return;
        const digest=tuple(row,local,action==='update',()=>{need.partial=true;});
        if (digest) {
          counts[i]++;
          remember(required,digest);
          link?.need(digest);
        }
      });
      if (parent.index>=0) handlers[parent.index].push((row,{action,before})=>{
        if (action!=='update' && action!=='insert') return;
        const digest=tuple(row,columns,action==='update');
        if (digest) remember(offered,digest);
        if (link) {
          const old=before?tuple(before,columns,true):undefined;
          if (old && old!==digest)
            throw new TransferConflict('整批事务不能修改被本批外键引用的父键值，请保留该键后再预检。');
          if (digest && old!==digest) link.offer(digest);
        }
        if (before) {
          const old=tuple(before,columns,true);
          if (old && old!==digest) remember(removed,old);
        }
      });
    }
  }
  check();
  return {
    primary:structures.map(s=>s.columns.filter(c=>c.primaryKey).map(c=>c.name)),
    observer(index:number):ObserveTransfer|undefined {
      const list=handlers[index];
      if (!list.length && !atomic) return;
      return (row,entry)=>{
        atomic?.begin(index,row,entry);
        // Merge keeps the target's original scalar whenever both text forms
        // agree. Never offer a key with a different type from the stored one.
        if (entry.action==='update' && entry.before) for (const {name} of checked[index]) {
          const next=row[name],old=entry.before[name];
          if (next!==old && next!=null && old!=null && String(next)===String(old))
            throw new TransferConflict('外键或父键在两端的类型不一致，请统一类型再传输。');
        }
        for (const handle of list) handle(row,entry);
      };
    },
    verify(index:number,proof:{target:object;relations:TargetRelations}) {
      check();
      if (proof.target!==dst || proof.relations.signature!==relations[index].signature) throw new TransferConflict(drift);
    },
    async finish(){
      check();
      const evidence:ParentEvidence[]=[];
      for (const need of needs) {
        if (need.partial && type==='postgresql') {
          const t=tables[need.child];
          const match=await catalogValue(dst,t,signal,
            'SELECT f.confmatchtype::text AS v FROM pg_catalog.pg_constraint f '+
            'JOIN pg_catalog.pg_class c ON c.oid=f.conrelid JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace '+
            "WHERE f.contype='f' AND n.nspname=$1 AND c.relname=$2 AND f.conname=$3",
            [t.schema??'public',t.table,need.constraint]);
          if (match!=='s') throw new TransferConflict('复合父键仅部分为空，请核对外键匹配规则。');
        }
        let needsWrite=false;
        for (const key of need.offered) if (need.required.delete(key)) needsWrite=true;
        if (need.parent.index>=0 && need.child!==need.parent.index) evidence.push({
          child:need.child,parent:need.parent.index,needsWrite,removed:need.removed.size>0,
        });
      }
      for (const parent of parents.values()) {
        const missing=needs.filter(n=>n.parent===parent && n.required.size);
        if (!missing.length) continue;
        const fields=new Set(missing.flatMap(n=>n.columns));
        const tree=missing.some(n=>n.child===parent.index)?trees[parent.index]:undefined;
        if (tree) for (const column of tree.projection) fields.add(column);
        check();
        // SELECT on an ordinary PostgreSQL parent includes inherited rows.
        // Those rows cannot satisfy an FK to the parent. Declarative partitions
        // do participate, so do not indiscriminately switch to SELECT ONLY.
        if (type==='postgresql') {
          const t=parent.address;
          const valid=await catalogValue(dst,t,signal,
            "SELECT CASE WHEN c.relkind='p' OR (c.relkind='r' AND NOT EXISTS ("+
            "SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid)) THEN 'ok' ELSE 'unsupported' END AS v "+
            'FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace '+
            'WHERE n.nspname=$1 AND c.relname=$2',[t.schema??'public',t.table]);
          if (valid!=='ok') throw new TransferConflict('无法通过传统继承表核对父键，请单独核对父表。');
        }
        if (type==='sqlite' && dst.capabilities?.['sql.committed-stream']!==true) return reject();
        await tableReader(registry,parent.address,[...fields],undefined,'transfer')(async rows=>{
          check();
          if (tree) for (const row of rows) tree.include(row);
          for (const row of rows) for (const need of missing) {
            if (!need.required.size) continue;
            const digest=tuple(row,need.columns);
            if (digest && !need.removed.has(digest)) need.required.delete(digest);
          }
        },signal);
        const gap=missing.find(n=>n.required.size);
        if (gap) throw new TransferConflict('目标表「'+tables[gap.child].table+'」有 '+gap.required.size+
          ' 组父键无法匹配。请核对父表「'+parent.address.table+'」的筛选范围、字段映射和已有数据。');
      }
      check();
      return {counts,order:transferOrder(graph,evidence,!!atomic),orders:trees.map(tree=>tree?.order())};
    },
  };
}
