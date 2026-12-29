import { Client, type ClientConfig } from 'pg';
import { routineResult, type RoutineQuery } from '../routines';
import { catalogResult, networkCatalog, pageSql, type SqlCatalogRequest } from '../catalogSearch';

const connect = "d.datallowconn AND NOT d.datistemplate AND pg_catalog.has_database_privilege(d.oid,'CONNECT')";
const visible = 'EXISTS (SELECT 1 FROM pg_catalog.pg_database d WHERE d.datname=pg_catalog.current_database()' +
  ' AND d.datname::text COLLATE "C"=$1 AND ' + connect + ')' +
  " AND n.nspname !~ '^pg_' AND n.nspname<>'information_schema'" +
  " AND pg_catalog.has_schema_privilege(n.oid,'USAGE')";

function statement(req: SqlCatalogRequest, configured?: string) {
  if (req.action === 'databases') {
    return {
      text: 'SELECT d.datname AS object_name FROM pg_catalog.pg_database d WHERE ' + connect +
        (configured ? ' AND d.datname::text COLLATE "C"=$1' : '') + ' ORDER BY d.datname COLLATE "C"',
      values: configured ? [configured] : [],
    };
  }
  const values = [req.database];
  if (req.action === 'schemas') {
    return {
      text: 'SELECT n.nspname AS object_name FROM pg_catalog.pg_namespace n WHERE ' + visible +
        ' ORDER BY n.nspname COLLATE "C"',
      values,
    };
  }
  const column = req.action === 'search' && req.field === 'column';
  let text = 'SELECT n.nspname AS schema_name, t.relname AS object_name,' +
    " CASE WHEN t.relkind='v' THEN 'view' ELSE 'table' END AS object_type" +
    (column ? ', c.attname AS column_name' : '') +
    ' FROM pg_catalog.pg_class t JOIN pg_catalog.pg_namespace n ON n.oid=t.relnamespace' +
    (column ? ' JOIN pg_catalog.pg_attribute c ON c.attrelid=t.oid AND c.attnum>0 AND NOT c.attisdropped' : '') +
    ' WHERE ' + visible + " AND t.relpersistence<>'t'" +
    (req.type === 'any' ? " AND t.relkind IN ('r','p','v')" :
      req.type === 'view' ? " AND t.relkind='v'" : " AND t.relkind IN ('r','p')") +
    (column ? " AND pg_catalog.has_column_privilege(t.oid,c.attnum,'SELECT')" :
      " AND (pg_catalog.has_table_privilege(t.oid,'SELECT') OR pg_catalog.has_any_column_privilege(t.oid,'SELECT'))");
  if (req.schema) text += ' AND n.nspname::text COLLATE "C"=$' + values.push(req.schema);
  if (req.action === 'resolve') {
    text += ' AND t.relname::text COLLATE "C"=$' + values.push(req.name);
  } else if (req.query) {
    const field = column ? 'c.attname' : 't.relname';
    text += ' AND pg_catalog.strpos(pg_catalog.lower(' + field + '::text),pg_catalog.lower($' +
      values.push(req.query) + '::text))>0';
  }
  text += ' ORDER BY n.nspname COLLATE "C", t.relname COLLATE "C"' + (column ? ', c.attnum' : '') + pageSql(req);
  return { text, values };
}

export async function postgresCatalog(req: SqlCatalogRequest, signal: AbortSignal, options: ClientConfig, configured?: string) {
  const query = statement(req, configured);
  return catalogResult('postgresql', req, await fetchRows(signal,options,query,'schema' in req && req.schema ?
    {database:req.database,schema:req.schema}:undefined));
}

export async function postgresRoutines(scope:RoutineQuery,signal:AbortSignal,options:ClientConfig) {
  const {request,database,page}=scope;
  const values=[database];
  const kind="CASE p.prokind WHEN 'p' THEN 'procedure' ELSE 'function' END";
  // Restrict search_path and expose only type identities, never argument names, defaults or source.
  const signature="('(' || pg_catalog.oidvectortypes(p.proargtypes) || ')')";
  let text='SELECT n.nspname AS schema_name, p.proname AS object_name, '+kind+' AS object_type, '+signature+
    ' AS signature FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON p.pronamespace=n.oid WHERE '+
    visible+" AND p.prokind IN ('p','f','w') AND pg_catalog.has_function_privilege(p.oid,'EXECUTE')";
  if(request.action==='resolveRoutine') {
    const item=request.routine;
    text+=' AND n.nspname::text COLLATE "C"=$2 AND p.proname::text COLLATE "C"=$3 AND '+kind+
      '=$4 AND '+signature+' COLLATE "C"=$5';
    values.push(item.schema!,item.name,item.type,item.signature!);
  } else if(request.query) {
    text+=' AND pg_catalog.strpos(pg_catalog.lower(p.proname::text),pg_catalog.lower($2::text))>0';
    values.push(request.query);
  }
  text+=' ORDER BY n.nspname COLLATE "C", p.proname COLLATE "C", p.oid'+page;
  return routineResult(scope,true,await fetchRows(signal,options,{text,values}));
}

async function fetchRows(signal:AbortSignal,options:ClientConfig,query:{text:string;values:string[]},req?:{database:string;schema:string}) {
  const client = new Client({ ...options, options: '-c search_path=pg_catalog',
    statement_timeout: 10000, query_timeout: 11000 });
  client.on('error', () => {});
  let inaccessible = false;
  const rows = await networkCatalog(signal, async () => {
    await client.connect();
    signal.throwIfAborted();
    // An inaccessible scope must not be mistaken for a successful empty page.
    if (req) {
      const checked = await client.query({
        text: 'SELECT 1 FROM pg_catalog.pg_namespace n WHERE ' + visible +
          ' AND n.nspname::text COLLATE "C"=$2 LIMIT 1',
        values: [req.database, req.schema],
      });
      signal.throwIfAborted();
      inaccessible = checked.rows.length !== 1;
      if (inaccessible) return [];
    }
    return (await client.query(query)).rows;
  }, () => { void client.end().catch(() => {}); });
  if (inaccessible) throw Error('指定的 Schema 不存在或无访问权限，请核对范围。');
  return rows;
}
