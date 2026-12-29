import { createConnection, type ConnectionOptions, type RowDataPacket } from 'mysql2';
import type { Socket } from 'node:net';
import { routineResult, type RoutineQuery } from '../routines';
import { catalogResult, networkCatalog, pageSql, type SqlCatalogRequest } from '../catalogSearch';

function statement(req: Exclude<SqlCatalogRequest, { action: 'schemas' }>, configured?: string) {
  if (req.action === 'databases') {
    const scope = configured ? 'CAST(SCHEMA_NAME AS BINARY) = CAST(? AS BINARY)'
      : "LOWER(SCHEMA_NAME) NOT IN ('information_schema','performance_schema','mysql','sys')";
    return {
      sql: 'SELECT SCHEMA_NAME AS object_name FROM information_schema.SCHEMATA WHERE ' + scope +
        ' ORDER BY CAST(SCHEMA_NAME AS BINARY)',
      values: configured ? [configured] : [],
    };
  }
  const column = req.action === 'search' && req.field === 'column';
  const values = [req.database, req.database];
  let sql = 'SELECT t.TABLE_NAME AS object_name, ' +
    "CASE WHEN t.TABLE_TYPE = 'VIEW' THEN 'view' ELSE 'table' END AS object_type" +
    (column ? ', c.COLUMN_NAME AS column_name' : '') +
    ' FROM information_schema.TABLES t' +
    (column ? ' JOIN information_schema.COLUMNS c ON c.TABLE_SCHEMA=t.TABLE_SCHEMA AND c.TABLE_NAME=t.TABLE_NAME' +
      ' AND CAST(c.TABLE_SCHEMA AS BINARY)=CAST(t.TABLE_SCHEMA AS BINARY)' +
      ' AND CAST(c.TABLE_NAME AS BINARY)=CAST(t.TABLE_NAME AS BINARY)' : '') +
    ' WHERE t.TABLE_SCHEMA=? AND CAST(t.TABLE_SCHEMA AS BINARY)=CAST(? AS BINARY)' +
    (req.type === 'any' ? " AND t.TABLE_TYPE IN ('BASE TABLE','VIEW')" :
      req.type === 'view' ? " AND t.TABLE_TYPE='VIEW'" : " AND t.TABLE_TYPE='BASE TABLE'");
  if (req.action === 'resolve') {
    sql += ' AND CAST(t.TABLE_NAME AS BINARY)=CAST(? AS BINARY)';
    values.push(req.name);
  } else if (req.query) {
    const field = column ? 'c.COLUMN_NAME' : 't.TABLE_NAME';
    sql += ' AND LOCATE(CAST(LOWER(CONVERT(? USING utf8mb4)) AS BINARY),' +
      'CAST(LOWER(CONVERT(' + field + ' USING utf8mb4)) AS BINARY))>0';
    values.push(req.query);
  }
  sql += ' ORDER BY CAST(t.TABLE_NAME AS BINARY)' + (column ? ', c.ORDINAL_POSITION' : '') + pageSql(req);
  return { sql, values };
}

export async function mysqlCatalog(req: SqlCatalogRequest, signal: AbortSignal, options: ConnectionOptions) {
  if (req.action === 'schemas') return { kind: 'names' as const, names: [] };
  const database = req.action === 'databases' ? options.database : req.database;
  const { sql, values } = statement(req, options.database);
  return catalogResult('mysql', req, await fetchRows(signal, options, database, sql, values));
}

export async function mysqlRoutines(scope: RoutineQuery, signal: AbortSignal, options: ConnectionOptions) {
  const {database,request,page}=scope;
  const values=[database];
  let sql="SELECT ROUTINE_NAME AS object_name, LOWER(ROUTINE_TYPE) AS object_type FROM information_schema.ROUTINES " +
    "WHERE CAST(ROUTINE_SCHEMA AS BINARY)=CAST(? AS BINARY) AND ROUTINE_TYPE IN ('FUNCTION','PROCEDURE')";
  if (request.action==='resolveRoutine') {
    sql+=' AND CAST(ROUTINE_NAME AS BINARY)=CAST(? AS BINARY) AND LOWER(ROUTINE_TYPE)=?';
    values.push(request.routine.name,request.routine.type);
  } else if (request.query) {
    sql+=' AND LOCATE(CAST(LOWER(CONVERT(? USING utf8mb4)) AS BINARY),CAST(LOWER(CONVERT(ROUTINE_NAME USING utf8mb4)) AS BINARY))>0';
    values.push(request.query);
  }
  sql+=' ORDER BY CAST(ROUTINE_NAME AS BINARY), ROUTINE_TYPE'+page;
  return routineResult(scope,false,await fetchRows(signal,options,database,sql,values));
}

async function fetchRows(signal:AbortSignal,options:ConnectionOptions,database:string|undefined,sql:string,values:string[]) {
  // Keep the configured TLS identity and the adapter's existing SSH route.
  let socket: Socket | undefined;
  let client: ReturnType<typeof createConnection> | undefined;
  const rows = await networkCatalog(signal, async () => {
    client = createConnection({ ...options, database, multipleStatements: false,
      stream: () => (socket = options.stream()) });
    client.on('error', () => {});
    const [result] = await client.promise().execute<RowDataPacket[]>({ sql, timeout: 10000 }, values);
    return result;
  }, () => {
    client?.destroy();
    socket?.destroy();
  });
  return rows;
}
