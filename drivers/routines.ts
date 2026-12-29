export interface SqlRoutine {
  database: string;
  schema?: string;
  packageName?: string;
  name: string;
  type: 'function' | 'procedure';
  signature?: string;
}
export type SqlRoutineList = {action:'routines'; database:string; query:string; offset:number; limit:number};
export type SqlRoutineRequest = SqlRoutineList | {action:'resolveRoutine'; routine:SqlRoutine};
export type SqlRoutineResult = {kind:'routines'; items:SqlRoutine[]; hasMore:boolean};
export type SqlRoutines = (request:SqlRoutineRequest, signal:AbortSignal) => Promise<SqlRoutineResult>;

const bad = '例程目录参数或返回值无效，请重新选择。';
function valid(value:unknown): value is string {
  return typeof value==='string' && value.length>0 && value.length<=2048 && !/[\p{Cc}\p{Cf}\p{Cs}]/u.test(value);
}

export function routineRequest(input:SqlRoutineRequest, pg:boolean, fixed?:string) {
  const request=structuredClone(input);
  const exact=request.action==='resolveRoutine';
  if (exact) {
    const item=request.routine;
    if (Object.keys(request).length!==2 || Object.keys(item).length!==(pg?5:3) ||
        !valid(item.name) || !['function','procedure'].includes(item.type) ||
        (pg && (!valid(item.schema) || !valid(item.signature)))) throw Error(bad);
  } else if (request.action!=='routines' || Object.keys(request).length!==5 ||
    !(request.query==='' || (valid(request.query) && request.query.length<=128)) ||
    !Number.isSafeInteger(request.offset) || request.offset<0 || request.offset>1000000 ||
    !Number.isSafeInteger(request.limit) || request.limit<1 || request.limit>100) throw Error(bad);
  const database=exact?request.routine.database:request.database;
  if (!valid(database) || (fixed && database!==fixed)) throw Error('例程查询超出当前连接的数据库范围。');
  const page=exact?' LIMIT 2':' LIMIT '+(request.limit+1)+' OFFSET '+request.offset;
  return {request,database,page};
}

export type RoutineQuery = ReturnType<typeof routineRequest>;

export function routineResult({request,database}:RoutineQuery, pg:boolean, rows:Record<string,unknown>[]):SqlRoutineResult {
  const exact=request.action==='resolveRoutine';
  const limit=exact?1:request.limit;
  if (exact && rows.length!==1) throw Error(bad);
  const items=rows.slice(0,limit).map((row):SqlRoutine=>{
    const {object_name:name,object_type:type,schema_name:schema,signature}=row;
    if (!valid(name) || (type!=='function' && type!=='procedure')) throw Error(bad);
    const item:SqlRoutine={database,name,type};
    if (pg) {
      if (!valid(schema) || !valid(signature)) throw Error(bad);
      Object.assign(item,{schema,signature});
    }
    if (exact && (name!==request.routine.name || type!==request.routine.type ||
        item.schema!==request.routine.schema || item.signature!==request.routine.signature)) throw Error(bad);
    return item;
  });
  return {kind:'routines',items,hasMore:rows.length>limit};
}
