import {createHash,randomUUID} from 'node:crypto';
import type {ColumnMeta,TableStructure} from '@host/src/shared/types/database';
import type {QueryChange, QueryEditField, QueryEditPreview, QueryEditRequest, QueryValue} from '@host/src/shared/types/queryEdits';
import {isProduction} from '@host/src/shared/utils/production';
import type {ConnectionRegistry} from '@host/src/main/drivers/registry';
import type {SnapshotSources} from '@host/src/main/plugins/snapshotSources';
import type {WriteTarget} from '@host/src/main/ipc/production';
import {applyGridMutations} from './tableGrid';
import {simpleSelection,type QueryTable} from '@host/src/main/ipc/querySelection';

type Source=ReturnType<SnapshotSources['editSource']>;
type Grant={token:string;row:number;signature:string;pending:boolean;used:boolean};
type Registry=Pick<ConnectionRegistry,'getSession'|'getSqlAdapter'>;
type Adapter=ReturnType<Registry['getSqlAdapter']>;
const stale='结果或表结构已变化，请重新查询后再修改。';
const invalid='提交的字段、原值或修改范围无效。';
const baseOnly='无法确认是唯一的普通表，请在表格中核对目标。';

function signature(table:TableStructure) {
  return createHash('sha256').update(JSON.stringify([table.database,table.schema,table.table,
    table.columns.map(c=>[c.name,c.type,c.primaryKey,c.nullable,c.autoIncrement]),table.ddl])).digest('hex');
}

function fieldKind(column:ColumnMeta):QueryEditField['kind']|undefined {
  if(/^(?:(?:tiny|small|medium|big)?int(?:eger)?)(?:\(\d+\))?(?: unsigned)?$/i.test(column.type)) return 'integer';
  if(/^(?:varchar|character varying|nvarchar|(?:tiny|medium|long)?text)(?:\(\d+\))?$/i.test(column.type)) return 'text';
  if(/^boolean$/i.test(column.type)) return 'boolean';
}

function valid(kind:QueryEditField['kind']|undefined,value:unknown):value is Exclude<QueryValue,null> {
  if(kind==='text') return typeof value==='string' && value.length<=65536 && !/[\x00\ufffd\ud800-\udfff]/u.test(value);
  if(kind==='integer') return Number.isSafeInteger(value);
  if(kind==='boolean') return typeof value==='boolean';
  return false;
}

function snapshot(source:Source, index:number, table:TableStructure) {
  const {names,rows}=source;
  const meta=new Map(table.columns.map(c=>[c.name,c]));
  if (!Number.isSafeInteger(index) || index<0 || index>=rows.length || meta.size!==table.columns.length ||
      !names.every(n=>meta.has(n))) throw Error(stale);
  const keys=table.columns.filter(c=>c.primaryKey);
  if (!keys.length || !keys.every(c=>names.includes(c.name))) throw Error('结果中缺少完整主键，请选取所有主键列。');
  const seen=new Set<string>();
  const columns=keys.map(c=>({kind:fieldKind(c),index:names.indexOf(c.name)}));
  if(source.session.config.type==='sqlite' && columns.some(c=>c.kind!=='integer'))
    throw Error('SQLite 只支持核对整数主键，无法保证文本主键逐字节一致。');
  for (const row of rows) {
    const identity=columns.map(c=>{
      const v=row[c.index];
      // PostgreSQL int8 and lossless MySQL BIGINT may arrive as a decimal string.
      const long=source.session.config.type!=='sqlite' && c.kind==='integer' && typeof v==='string' && /^(?:0|-?[1-9]\d{0,19})$/.test(v);
      if(!long && (!valid(c.kind,v) || !String(v).trim())) throw Error('主键值不完整或无法精确核对。');
      return String(v);
    });
    const key=JSON.stringify(identity);
    if(seen.has(key)) throw Error('结果中存在重复主键，无法确认行身份。');
    seen.add(key);
  }
  const row=rows[index];
  const fields:QueryEditField[]=[];
  names.forEach((name,i)=>{
    const col=meta.get(name)!;
    const kind=fieldKind(col);
    const value=row[i];
    if(!col.primaryKey && kind && (value===null || valid(kind,value)))
      fields.push({name,type:col.type,nullable:col.nullable,kind,value});
  });
  if(!fields.length) throw Error('没有可核对原值的非主键文本、整数或布尔列。');
  return {keys:keys.map(c=>({name:c.name,value:row[names.indexOf(c.name)] as QueryValue})),fields};
}

// Only the strict ASCII identifiers from querySelection.ts are interpolated. No user predicates or values.
// One catalog query before execution binds the result to the original table and primary-key definition.
async function tableStamp(adapter:Adapter,dialect:string,t:QueryTable,signal?:AbortSignal,structure?:TableStructure) {
  const sql=dialect==='sqlite'
    ? "SELECT sql AS ddl, rootpage, (SELECT schema_version FROM main.pragma_schema_version) AS revision "+
      "FROM main.sqlite_master WHERE type='table' AND name='"+t.table+"' AND sql LIKE 'CREATE TABLE%' "+
      "AND NOT EXISTS (SELECT 1 FROM main.sqlite_master WHERE name='pragma_schema_version' COLLATE NOCASE) "+
      "AND NOT EXISTS (SELECT 1 FROM temp.sqlite_master WHERE type IN ('table','view') AND name='"+t.table+"' COLLATE NOCASE)"
    : dialect==='mysql'
    ? "SELECT col.COLUMN_NAME,col.COLUMN_TYPE,col.COLUMN_KEY,col.EXTRA,col.IS_NULLABLE,CAST(t.CREATE_TIME AS CHAR) AS created "+
      "FROM information_schema.COLUMNS col JOIN information_schema.TABLES t "+
      "ON t.TABLE_SCHEMA=col.TABLE_SCHEMA AND t.TABLE_NAME=col.TABLE_NAME "+
      "WHERE col.TABLE_SCHEMA=DATABASE() AND col.TABLE_NAME='"+t.table+"' AND t.TABLE_TYPE='BASE TABLE' "+
      "AND t.ENGINE='InnoDB' ORDER BY col.ORDINAL_POSITION"
    : "SELECT c.oid,a.attname,a.atttypid,a.atttypmod,a.attnotnull,a.attnum,idx.indkey::text AS keys,idx.indnkeyatts AS key_count "+
      "FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON c.relnamespace=n.oid "+
      "JOIN pg_catalog.pg_attribute a ON a.attrelid=c.oid AND a.attnum>0 AND NOT a.attisdropped "+
      "JOIN pg_catalog.pg_index idx ON idx.indrelid=c.oid AND idx.indisprimary "+
      "WHERE c.relkind='r' AND n.nspname='"+t.schema+"' AND c.relname='"+t.table+"' "+
      "AND NOT EXISTS (SELECT 1 FROM pg_catalog.pg_inherits i WHERE i.inhparent=c.oid) ORDER BY a.attnum";
  const result=await adapter.executeQuery(sql,t.database,signal);
  const page=result.results[0];
  if(result.hasError || result.results.length!==1 || !page?.rows.length || page.error || page.cancelled) throw Error(baseOnly);
  if(structure && dialect!=='sqlite') {
    // information_schema may hide one component under column-level grants.
    // Check the index definition independently. INCLUDE attributes are not keys.
    const expected=structure.columns.filter(c=>c.primaryKey).map(c=>c.name);
    const complete=(names:unknown[])=>expected.length>0 && expected.length===names.length &&
      new Set(names).size===names.length && expected.every(name=>names.includes(name));
    if(dialect==='postgresql') {
      const {keys,key_count}=page.rows[0];
      const positions=String(keys).split(' ').slice(0,Number(key_count));
      const names=positions.map(n=>page.rows.find(r=>String(r.attnum)===n)?.attname);
      if(Number(key_count)!==positions.length || !complete(names)) throw Error(baseOnly);
    } else {
      const primary=structure.indexes.filter(i=>i.primary && i.unique);
      if(primary.length!==1 || !complete(primary[0].columns) ||
          !complete(page.rows.filter(r=>r.COLUMN_KEY==='PRI').map(r=>r.COLUMN_NAME))) throw Error(baseOnly);
    }
  }
  return createHash('sha256').update(JSON.stringify(page.rows)).digest('hex');
}

function changesFor(input:QueryChange[],fields:QueryEditField[]) {
  if(!Array.isArray(input) || !input.length || input.length>fields.length) throw Error(invalid);
  const next=new Map<string,QueryValue>();
  const old=new Map<string,QueryValue>();
  for(const change of input){
    if(!change || typeof change!=='object' || Object.keys(change).length!==2 ||
        !Object.hasOwn(change,'value') || !Object.hasOwn(change,'name')) throw Error(invalid);
    const field=fields.find(c=>c.name===change.name);
    if(!field || next.has(field.name) || change.value===field.value ||
        (change.value===null ? !field.nullable : !valid(field.kind,change.value))) throw Error(invalid);
    next.set(field.name,change.value);
    old.set(field.name,field.value);
  }
  return {originalValues:Object.fromEntries(old),changes:Object.fromEntries(next)};
}

/** The source owns the target, keys and originals. A grant cannot outlive its snapshot. */
export class QueryEdits {
  private grants=new WeakMap<QueryTable,Grant>();
  constructor(private registry:Registry,private sources:SnapshotSources,
    private approve:(id:string,target:WriteTarget)=>Promise<boolean>) {}

  async capture(id:string,sql:string,database?:string,signal?:AbortSignal,boundCount?:number) {
    const {config,adapter}=this.registry.getSession(id);
    if(config.readOnly || adapter.capabilities?.['sql.safe-mutations']!==true) return;
    const t=simpleSelection(sql,config.type,database,undefined,boundCount);
    if(!t) return;
    try {
      const stamp=await tableStamp(this.registry.getSqlAdapter(id),config.type,t,signal);
      return {sql,stamp,boundCount};
    } catch {
      signal?.throwIfAborted();
      // Denied catalog access must not suppress the user's read. The result remains read-only.
      return;
    }
  }

  private current(id:string) {
    const src=this.sources.editSource(id);
    if(src.session.adapter.capabilities?.['sql.safe-mutations']!==true) throw Error('连接器不支持校验原值和影响行数。');
    return src;
  }

  async prepare(id:string,row:number):Promise<QueryEditPreview> {
    const source=this.current(id);
    const {table:t,session:{config}}=source;
    if(!Number.isSafeInteger(row) || row<0 || row>=source.rows.length) throw Error(invalid);
    const adapter=this.registry.getSqlAdapter(config.id);
    const structure=await adapter.getTableStructure(t.database,t.table,t.schema);
    if(await tableStamp(adapter,config.type,t,undefined,structure)!==source.stamp) throw Error(stale);
    const values=snapshot(source,row,structure);
    const existing=this.grants.get(t);
    if(this.current(id).table!==t || existing?.pending || existing?.used) throw Error(stale);
    const token=randomUUID();
    this.grants.set(t,{token,row,signature:signature(structure),pending:false,used:false});
    return {...values,token,target:[config.name,t.database,t.schema,t.table].filter(Boolean).join(' / '),
      production:isProduction(config,config.type==='sqlite'?undefined:t.database)};
  }

  async apply(req:QueryEditRequest,check:()=>void) {
    if(!req || typeof req!=='object' || Object.keys(req).length!==4 ||
        !['source','row','token','changes'].every(k=>Object.hasOwn(req,k))) throw Error(invalid);
    const {source:id,row,token,changes}=req;
    const source=this.current(id);
    const {table:t,session:{config}}=source;
    const grant=this.grants.get(t);
    if(!grant || grant.pending || grant.used || grant.token!==token || grant.row!==row) throw Error(stale);
    const verify=()=>{
      check();
      if(this.current(id).table!==t || this.grants.get(t)!==grant) throw Error(stale);
    };
    grant.pending=true;
    try {
      const adapter=this.registry.getSqlAdapter(config.id);
      const structure=await adapter.getTableStructure(t.database,t.table,t.schema);
      verify();
      if(signature(structure)!==grant.signature) throw Error(stale);
      const {keys,fields}=snapshot(source,row,structure);
      const mutation={type:'update' as const,primaryKeys:Object.fromEntries(keys.map(k=>[k.name,k.value])),
        ...changesFor(changes,fields)};
      await this.approve(config.id,{database:t.database,table:[t.schema,t.table].filter(Boolean).join('.'),
        action:'修改查询结果 · 1 行 '+changes.length+' 列',unscoped:config.type==='sqlite'});
      verify();
      if(await tableStamp(adapter,config.type,t,undefined,structure)!==source.stamp) throw Error(stale);
      verify();
      const result=await applyGridMutations(this.registry,{...t,connectionId:config.id,mutations:[mutation]},latest=>{
        verify();
        if(signature(latest)!==grant.signature) throw Error(stale);
        grant.used=true;
      });
      if(!result.success || result.affectedRows!==1) throw Error('未确认写入。可能存在并发冲突、约束或权限问题，请重新查询并核对原值。');
    } finally {
      grant.pending=false;
    }
  }
}
