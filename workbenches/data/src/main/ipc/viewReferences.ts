import type {SqlBoundQuery} from '@host/sdk/adapter';
import type {ObjectReference,ReferenceRequest,ReferenceResult} from '@host/src/shared/types/catalog';
import {sqliteName,sqliteSources} from './sqliteViewSources';
export {sqliteSources} from './sqliteViewSources';

type Engine='mysql'|'postgresql'|'sqlite';
const check=(ok:unknown)=>{if(!ok)throw Error('无法完整核对视图来源。')};
function label(value:unknown):string {
  if(typeof value!=='string' || !value || value.length>512 || /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(value))
    throw Error('对象名称不明确。');
  return value;
}

// Read only catalog metadata. Do not execute stored definitions or interpolate object names.
// Limit the reverse scan of SQLite definitions to 2 MiB and 2,000 objects, with the selected object first.
const sqliteCatalog="SELECT name,type,CASE WHEN type='view' AND length(CAST(sql AS BLOB))<=65536 "+
  "AND sum(CASE WHEN type='view' THEN length(CAST(sql AS BLOB)) ELSE 0 END) "+
  "OVER(ORDER BY name=? DESC,type DESC,name) <=2097152 THEN sql END AS source "+
  "FROM main.sqlite_schema WHERE type IN ('view','table') AND substr(name,1,7)<>'sqlite_' "+
  "ORDER BY name=? DESC,type DESC,name LIMIT 2001";
const mysqlLinks="SELECT DISTINCT u.VIEW_NAME AS owner_name,u.TABLE_NAME AS target_name,"+
  "t.TABLE_TYPE AS target_type FROM information_schema.VIEW_TABLE_USAGE u "+
  "JOIN information_schema.TABLES t ON CAST(t.TABLE_SCHEMA AS BINARY)=CAST(u.TABLE_SCHEMA AS BINARY) "+
  "AND CAST(t.TABLE_NAME AS BINARY)=CAST(u.TABLE_NAME AS BINARY) "+
  "WHERE CAST(u.VIEW_SCHEMA AS BINARY)=? AND CAST(u.TABLE_SCHEMA AS BINARY)=? "+
  "AND (CAST(u.VIEW_NAME AS BINARY)=? OR CAST(u.TABLE_NAME AS BINARY)=?) "+
  "ORDER BY owner_name,target_name LIMIT 501";
const pgLinks="SELECT DISTINCT a.nspname AS owner_schema,v.relname AS owner_name,"+
  "b.nspname AS target_schema,t.relname AS target_name,"+
  "CASE WHEN t.relkind='v' THEN 'VIEW' ELSE 'BASE TABLE' END AS target_type "+
  "FROM pg_catalog.pg_rewrite r JOIN pg_catalog.pg_class v ON v.oid=r.ev_class "+
  "JOIN pg_catalog.pg_namespace a ON a.oid=v.relnamespace "+
  "JOIN pg_catalog.pg_depend d ON d.objid=r.oid AND d.classid=CAST('pg_catalog.pg_rewrite' AS pg_catalog.regclass) "+
  "JOIN pg_catalog.pg_class t ON t.oid=d.refobjid AND d.refclassid=CAST('pg_catalog.pg_class' AS pg_catalog.regclass) "+
  "JOIN pg_catalog.pg_namespace b ON b.oid=t.relnamespace "+
  "WHERE r.rulename='_RETURN' AND v.relkind='v' AND t.relkind IN ('r','p','v') AND t.oid<>v.oid "+
  "AND ((a.nspname=$1 AND v.relname=$2) OR (b.nspname=$3 AND t.relname=$4)) "+
  "AND pg_catalog.has_schema_privilege(a.oid,'USAGE') AND pg_catalog.has_schema_privilege(b.oid,'USAGE') "+
  "AND pg_catalog.has_table_privilege(v.oid,'SELECT') AND pg_catalog.has_table_privilege(t.oid,'SELECT') "+
  "ORDER BY owner_schema,owner_name,target_schema,target_name LIMIT 501";

export async function readReferences(engine:Engine,req:ReferenceRequest,execute:SqlBoundQuery,signal:AbortSignal):Promise<ReferenceResult>{
  const {name,database,schema,type}=req;
  const object:ObjectReference={database,name,type,...(schema && {schema})};
  const result:ReferenceResult={kind:'references',object,partial:false,incoming:[],outgoing:[]};
  const same=(a:ObjectReference)=>a.name===name && a.schema===schema && a.type===type;
  const add=(view:ObjectReference,to:ObjectReference)=>{
    if(same(view))result.outgoing.push(to);
    if(same(to))result.incoming.push(view);
  };
  const read=async(sql:string,values:string[],limit:number)=>{
    signal.throwIfAborted();
    const data=await execute(sql,values,database,signal);
    signal.throwIfAborted();
    const [set]=data.results;
    check(data.hasError===false && data.results.length===1 && set.sql===sql && !set.error && !set.cancelled &&
      Array.isArray(set.rows) && set.rows.length===set.rowCount && set.rows.length<=limit);
    return set.rows;
  };
  if(engine==='sqlite') {
    const rows=await read(sqliteCatalog,[name,name],2001);
    if(rows.length>2000){rows.pop();result.partial=true}
    const index=new Map<string,ObjectReference>();
    for(const row of rows) {
      const name=label(row.name),id=sqliteName(name);
      if(index.has(id) || !(row.type==='table'||row.type==='view'))throw Error('目录不明确。');
      index.set(id,{database,name,type:row.type});
    }
    const actual=index.get(sqliteName(name));
    check(actual && same(actual));
    for(const row of rows) {
      if(row.type!=='view')continue;
      const view=index.get(sqliteName(label(row.name)))!;
      const sql=row.source;
      if(typeof sql!=='string'||!sql||Buffer.byteLength(sql)>65536){result.partial=true;continue}
      if(req.includeSource && same(view))result.source=sql;
      try {
        for(const target of sqliteSources(sql)){
          const ref=index.get(sqliteName(target));
          if(!ref)result.partial=true;
          else add(view,ref);
        }
      } catch {result.partial=true}
    }
    return result;
  }
  const pg=engine==='postgresql';
  if(type==='view' && req.includeSource) {
    const definition="SELECT CASE WHEN "+(pg?'OCTET_LENGTH':'LENGTH')+"(view_definition)<=65536 THEN view_definition END AS source "+
      "FROM information_schema.views WHERE "+(pg?"table_schema=$1 AND table_name=$2":
        "CAST(table_schema AS BINARY)=? AND CAST(table_name AS BINARY)=?")+" LIMIT 2";
    const data=await read(definition,[pg?label(schema):database,name],2);
    if(data.length===1 && typeof data[0].source==='string' && data[0].source && Buffer.byteLength(data[0].source)<=65536)
      result.source=data[0].source;
    else result.partial=true;
  }
  const rows=await read(pg?pgLinks:mysqlLinks,pg?[label(schema),name,label(schema),name]:[database,database,name,name],501);
  if(rows.length>500){rows.pop();result.partial=true}
  for(const row of rows) {
    const view:ObjectReference={database,name:label(row.owner_name),type:'view',...(pg&&{schema:label(row.owner_schema)})};
    check(row.target_type==='VIEW'||row.target_type==='BASE TABLE');
    const ref:ObjectReference={database,name:label(row.target_name),type:row.target_type==='VIEW'?'view':'table',
      ...(pg&&{schema:label(row.target_schema)})};
    check(same(view)||same(ref));
    add(view,ref);
  }
  return result;
}
