import type {Database} from 'sql.js';
import {quoteIdent} from '../../sdk/driver';
import {schemaDigest} from '../../drivers/schemaSession';
import {verifyFields,type SqlAppendRequest} from '../../drivers/tableStream';
import {inspectSqlite} from './schemaSession';

export function replacementIdentity(db:Database,req:SqlAppendRequest,storage:string) {
  const {structure,revision}=inspectSqlite(db,req.database,req.table,true,storage);
  const columns=db.exec('PRAGMA main.table_xinfo('+quoteIdent(req.table,'sqlite')+')')[0]?.values;
  if (!columns?.length || columns.some(c=>c[6]!==0)) throw Error('不能覆盖有生成列或隐藏列的表。');
  verifyFields(structure.columns.map(c=>c.name).sort(),[...req.fields].sort());
  verifyFields(structure.columns.filter(c=>c.primaryKey).map(c=>c.name).sort(),[...req.keys].sort());
  if (structure.foreignKeys.length) throw Error('不能覆盖有外键的表。');
  const unsafe=db.prepare(
    "SELECT 1 FROM main.sqlite_schema WHERE type='trigger' AND tbl_name=? COLLATE NOCASE "+
    "UNION ALL SELECT 1 FROM main.sqlite_schema t JOIN pragma_foreign_key_list(t.name,'main') f "+
    "WHERE t.type='table' AND f.[table]=? COLLATE NOCASE LIMIT 1",[req.table,req.table]);
  try {if (unsafe.step()) throw Error('不能覆盖带触发器或被外键引用的表。');}
  finally {unsafe.free();}
  // A DROP followed by an identical CREATE can reuse the same root page.
  // schema_version survives ordinary DML and the driver's atomic file replacement.
  const version=db.exec('PRAGMA main.schema_version')[0]?.values[0]?.[0];
  if (!Number.isSafeInteger(version)) throw Error('无法确认 SQLite 表结构版本。');
  return schemaDigest(revision,version);
}

// sql.js strips a leading UTF-8 BOM when reading a string. Check text in
// SQLite before decoding, and avoid copying blobs or oversized tables into JS.
// replaceRows rejects malformed UTF-8 (U+FFFD), unsafe integers and non-finite numbers.
export function checkReplacementValues(db:Database,req:SqlAppendRequest) {
  const sizes=req.fields.map(field=>{
    const col=quoteIdent(field,'sqlite');
    return 'CASE typeof('+col+") WHEN 'blob' THEN -1 WHEN 'text' THEN CASE WHEN "+
      'instr('+col+',char(65279))=1 OR instr('+col+',char(0))>0 THEN -1 ELSE length(CAST('+col+' AS BLOB)) END ELSE 0 END';
  });
  const stmt=db.prepare('SELECT '+sizes.join(',')+' FROM main.'+quoteIdent(req.table,'sqlite'));
  let rows=0,bytes=0;
  try {
    while (stmt.step()) {
      if (++rows>100_000 || rows*sizes.length>1_000_000) throw Error('整表覆盖的目标记录过多。');
      for (const size of stmt.get()) {
        if (typeof size!=='number' || size<0) throw Error('整表覆盖遇到无法无损核对的值。');
        if ((bytes+=size)>32*1024*1024) throw Error('整表覆盖的目标值超过 32 MiB。');
      }
    }
  } finally {stmt.free();}
}
