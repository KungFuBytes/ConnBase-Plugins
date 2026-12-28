import { createHash } from 'node:crypto';
import { qualifyTable, quoteIdent, type TableStructure } from '../sdk/driver';

type Engine = 'mysql' | 'postgresql' | 'sqlite';
export type SchemaRequest = { database: string; schema?: string; table: string; write: boolean };
export type SchemaInspection = {
  structure: TableStructure;
  identity: string;
  revision: string;
  addableColumns: string[];
  addableIndexes: string[];
};
export type SchemaStep = { kind: 'column'; name: string; type: string } |
  { kind: 'index'; name: string; columns: string[] };
export type SqlSchemaSession = (
  req: SchemaRequest,
  work: (session: {
    inspect(): Promise<SchemaInspection>;
    statement(step: SchemaStep): string;
    execute(step: SchemaStep): Promise<void>;
  }) => Promise<void>,
  signal: AbortSignal,
) => Promise<void>;

export function schemaDigest(...values: unknown[]): string {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

export function schemaName(engine: Engine, name: string): boolean {
  if (typeof name !== 'string' || !/^[\p{L}\p{N}_$]+$/u.test(name)) return false;
  if (engine === 'postgresql') return Buffer.byteLength(name) <= 63;
  if (engine === 'mysql') return name.length <= 64 && !/[\ud800-\udfff]/.test(name);
  return name.length <= 255;
}

export function schemaType(engine: Engine, type: string): boolean {
  if (typeof type !== 'string' || !/^[A-Za-z0-9(), ]{1,50}$/.test(type)) return false;
  if (engine === 'sqlite') return /^(integer|real|text|blob|numeric)$/i.test(type);
  const mysql = engine === 'mysql';
  if (mysql ? /^(?:(?:tinyint|smallint|mediumint|int|bigint)(?: unsigned)?|date|datetime|text|blob|json)$/i.test(type)
    : /^(smallint|integer|bigint|text|boolean|date|uuid|jsonb?|bytea)$/i.test(type)) return true;
  const sized = (mysql ? /^((?:var)?char)\(([1-9]\d{0,4})\)$/i : /^(character varying)\(([1-9]\d{0,7})\)$/i).exec(type);
  if (sized) return Number(sized[2]) <= (mysql ? (/^char$/i.test(sized[1]) ? 255 : 65535) : 10485760);
  const decimal = (mysql ? /^decimal\(([1-9]\d?),(0|[1-9]\d?)\)$/i :
    /^numeric\(([1-9]\d{0,3}),(0|[1-9]\d{0,3})\)$/i).exec(type);
  return !!decimal && Number(decimal[1]) <= (mysql ? 65 : 1000) &&
    Number(decimal[2]) <= Math.min(Number(decimal[1]), mysql ? 30 : 1000);
}

export function schemaRequest(engine: Engine, input: SchemaRequest, readOnly: boolean): SchemaRequest {
  const req = { ...input };
  if (Object.keys(req).some(k => !['database','schema','table','write'].includes(k)) ||
      typeof req.write !== 'boolean' || !schemaName(engine, req.table) ||
      (engine === 'sqlite' ? typeof req.database !== 'string' || !req.database || /[\0\r\n]/.test(req.database) ||
        /^sqlite_/i.test(req.table) : !schemaName(engine, req.database)) ||
      (engine === 'postgresql' ? !req.schema || !schemaName(engine, req.schema) : req.schema !== undefined)) {
    throw Error('结构部署范围无效，请核对数据库、Schema 和表名。');
  }
  if (req.write && readOnly) throw Error('只读连接不能部署表结构。');
  if (req.write && ((engine === 'postgresql' && /^(pg_|information_schema$)/i.test(req.schema!)) ||
      (engine === 'mysql' && /^(mysql|information_schema|performance_schema|sys)$/i.test(req.database)))) {
    throw Error('不能部署到系统目录。');
  }
  return req;
}

export function schemaStatement(engine: Engine, req: SchemaRequest, step: SchemaStep): string {
  const invalid = '仅支持追加普通可空列或有序的普通非唯一索引。';
  if (!step || !schemaName(engine, step.name)) throw Error(invalid);
  const quote = (name: string) => quoteIdent(name, engine);
  const table = engine === 'sqlite' ? quote(req.table) : qualifyTable(req.table, engine, req.database, req.schema);
  // In SQLite the database qualifier goes on the table in ALTER and on the index in CREATE INDEX.
  const prefix = engine === 'sqlite' ? 'main.' : '';
  if (step.kind === 'column' && schemaType(engine, step.type) &&
      Object.keys(step).every(k => ['kind','name','type'].includes(k))) {
    return 'ALTER TABLE ' + prefix + table + ' ADD COLUMN ' + quote(step.name) + ' ' + step.type;
  }
  if (step.kind === 'index' && Array.isArray(step.columns) && step.columns.length > 0 &&
      step.columns.length <= (engine === 'mysql' ? 16 : 32) &&
      Object.keys(step).every(k => ['kind','name','columns'].includes(k)) &&
      !(engine === 'sqlite' && /^sqlite_/i.test(step.name)) &&
      !(engine === 'mysql' && /^primary$/i.test(step.name)) &&
      Array.from(step.columns).every(c => schemaName(engine, c)) &&
      new Set(step.columns.map(c => engine === 'postgresql' ? c : c.toLowerCase())).size === step.columns.length) {
    return 'CREATE INDEX ' + prefix + quote(step.name) + ' ON ' + table + ' (' + step.columns.map(quote).join(', ') + ')';
  }
  throw Error(invalid);
}

// Borrowed operations are valid only while work is pending. A swallowed error or a
// detached, unawaited operation must never allow the enclosing transaction to commit.
export async function withSchemaWork(engine: Engine, req: SchemaRequest, work: Parameters<SqlSchemaSession>[1],
  signal: AbortSignal, access: {
    inspect(): Promise<SchemaInspection>;
    execute(sql: string, step: SchemaStep): Promise<void>;
  }): Promise<number> {
  let busy = false, failed = false, closed = false, written = 0;
  function check() {
    signal.throwIfAborted();
    if (closed || failed) throw Error('结构部署会话已结束。');
  }
  async function run<T>(fn: () => Promise<T>): Promise<T> {
    check();
    if (busy) {
      failed = true;
      throw Error('请逐步等待结构部署操作完成。');
    }
    busy = true;
    try {
      const result = await fn();
      check();
      return result;
    } catch (error) {
      failed = true;
      throw error;
    } finally { busy = false; }
  }
  try {
    check();
    await work({
      inspect: () => run(access.inspect),
      statement(step) {
        check();
        return schemaStatement(engine, req, structuredClone(step));
      },
      execute: input => run(async () => {
        if (!req.write) throw Error('结构预览不能执行操作。');
        const step = structuredClone(input);
        await access.execute(schemaStatement(engine, req, step), step);
        written++;
      }),
    });
    check();
    if (busy) throw Error('存在尚未完成的结构部署操作。');
    return written;
  } finally { closed = true; }
}
