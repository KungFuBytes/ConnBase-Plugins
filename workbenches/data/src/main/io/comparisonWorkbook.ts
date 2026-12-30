import { comparisonLabels, differenceTypes, type ComparedRow, type ComparisonSummary, type DifferenceFilter } from '@host/src/shared/types/rowComparison';
import type { TransferTable } from '@host/src/shared/types/transfer';
import { canonical, ComparisonError, rowId } from '@host/src/shared/utils/comparisonRows';
import { comparisonKeyCodec, mappedConversions } from '@host/src/shared/utils/comparisonConversion';
import { textWorkbook, WorkbookError } from './textWorkbook';

function tableName(table: TransferTable) {
  const quote = (name: string) => /[."]/.test(name) ? '"' + name.replace(/"/g, '""') + '"' : name;
  return [table.database, ...(table.schema ? [table.schema] : []), table.table].map(quote).join('.');
}

const invalid = '差异记录与对比范围不符，未生成报告。';
const encode = (value: unknown) => JSON.stringify(canonical(value));

function ensure(ok: unknown): asserts ok {
  if (!ok) throw new ComparisonError(invalid);
}

function losslessJson(value: unknown) {
  // JSON otherwise turns sparse arrays into NULLs, -0 into 0 and malformed UTF-16
  // into escape sequences that hide the invalid characters from the XML encoder.
  return JSON.stringify(value, (name, item) => {
    ensure(item !== undefined && !Object.is(item, -0) && !/[\ud800-\udfff]/u.test(name) &&
      (typeof item !== 'string' || !/[\ud800-\udfff]/u.test(item)));
    return item;
  });
}

function safely<T>(work: () => T): T {
  try { return work(); }
  catch (error) {
    if (error instanceof ComparisonError) throw error;
    throw new ComparisonError(error instanceof WorkbookError ? error.message : invalid);
  }
}

function cell(row: ComparedRow['left'], field: string | undefined): [string, string] {
  if (!row) return ['—', '无此行'];
  if (field === undefined) return ['—', '仅匹配键'];
  const value = row[field];
  if (value === null) return ['NULL', '数据库 NULL'];
  if (value === '') return ['""', '空字符串'];
  if (typeof value === 'string') return [value, '文本'];
  if (typeof value === 'boolean') return [String(value), '布尔'];
  if (typeof value === 'number') return [Object.is(value, -0) ? '-0' : String(value), '数字'];
  if (value instanceof Date) return [value.toISOString(), '日期时间（UTC）'];
  if (value instanceof Uint8Array) return [Buffer.from(value).toString('hex').toUpperCase(), '二进制（十六进制）'];
  // Reject values JSON would silently coerce, such as nested dates or binary fields.
  const json = losslessJson(value);
  if (encode(value) !== encode(JSON.parse(json))) throw new ComparisonError('复杂值无法无损写入 Excel。');
  return [json, Array.isArray(value) ? '数组（JSON）' : '对象（JSON）'];
}

export function comparisonWorkbook(summary: ComparisonSummary, left: TransferTable, right: TransferTable,
    filter: DifferenceFilter, matched: number): { add: (row: ComparedRow) => void; finish: () => Uint8Array } {
  return safely(() => build(summary, left, right, filter, matched));
}

function build(summary: ComparisonSummary, left: TransferTable, right: TransferTable,
    filter: DifferenceFilter, matched: number) {
  const keys = [...summary.keys], fields = [...summary.fields];
  const remaining = { ...summary.counts };
  const mode = filter.filter;
  const searched = !!filter.query.trim();
  ensure(mode === 'differences' || differenceTypes.includes(mode));
  const total = mode === 'differences' ? remaining.left + remaining.right + remaining.changed : remaining[mode];
  ensure([remaining.same, remaining.left, remaining.right, remaining.changed].every(n => Number.isSafeInteger(n) && n >= 0) &&
    remaining.same + remaining.changed + remaining.left === summary.leftRows &&
    remaining.same + remaining.changed + remaining.right === summary.rightRows &&
    Number.isSafeInteger(matched) && matched > 0 && matched <= total && (searched || matched === total));
  ensure(Array.isArray(summary.ignored));
  const names = [...keys, ...fields, ...summary.ignored];
  ensure(keys.length && new Set(names).size === names.length &&
    names.every(s => typeof s === 'string' && s.length && !/[\0\ufffd\ud800-\udfff]/u.test(s)));
  ensure(summary.match.kind === 'primary' || (summary.match.kind === 'unique' &&
    JSON.stringify(summary.match.fields) === JSON.stringify(keys)));
  const {mapping}=summary;
  ensure(mapping.kind==='names' || mapping.kind==='pairs' || mapping.kind==='partial');
  const conversions=mappedConversions(mapping);
  const codec=comparisonKeyCodec(mapping,keys);
  const targets=new Map<string,string>();
  if (mapping.kind!=='names') {
    ensure(mapping.key===summary.match.kind && mapping.pairs.length===names.length);
    for (const {left,right} of mapping.pairs) {
      ensure(names.includes(left) && !targets.has(left) && typeof right==='string' && right.length);
      targets.set(left,right);
    }
    ensure(new Set(targets.values()).size===names.length);
    if (mapping.kind==='partial') {
      ensure(mapping.key==='unique' && fields.length && !summary.excluded.length);
      const {left,right}=mapping.omitted;
      ensure(Array.isArray(left) && Array.isArray(right) && left.length+right.length>0);
      const valid=(list:string[])=>list.every(name=>typeof name==='string' && name.length) &&
        new Set(list).size===list.length;
      ensure(valid([...names,...left]) && valid([...targets.values(),...right]));
    }
  }
  const book = textWorkbook();
  const write = book.worksheet('差异报告', [13, 42, 24, 34, 16, 34, 16, 30, 30, ...(targets.size?[24]:[]),
    ...(codec.rules.size?[42]:[])]);
  write(['状态', '匹配键', '字段名', '左值', '左类型', '右值', '右类型', '左库表', '右库表',
    ...(targets.size?['右方字段名']:[]), ...(codec.rules.size?['右方匹配键原值']:[])]);
  const a = tableName(left), b = tableName(right);
  const scope = book.worksheet('对比范围', [22, 76]);
  scope(['项目', '范围']);
  scope(['左库表', a]);
  scope(['右库表', b]);
  scope(['数据范围', '两侧分别读取会话可见数据，非同一快照']);
  scope(['筛选', mode === 'differences' ? '全部差异' : comparisonLabels[mode]]);
  scope(['已搜索', searched ? '是' : '否']);
  scope(['匹配方式', summary.match.kind === 'primary' ? '主键' : '业务键']);
  scope(['匹配字段', JSON.stringify(summary.keys)]);
  if (mapping.kind!=='names') {
    scope(['右方匹配字段',losslessJson(keys.map(k=>targets.get(k)))]);
    scope(['字段映射',losslessJson(mapping.pairs)]);
    if (conversions.size) {
      scope(['类型转换','按右方声明类型核对。明细保留两侧原值，转换仅用于对比和实际写入。']);
      for (const {left,right,conversion} of mapping.pairs) if (conversion)
        scope(['转换列',left+' ('+conversion.from+') → '+right+' ('+conversion.to+')']);
    }
    if (mapping.kind==='partial') {
      scope(['左方未映射列',losslessJson(mapping.omitted.left)]);
      scope(['右方未映射列',losslessJson(mapping.omitted.right)]);
    }
  }
  if (summary.match.kind === 'unique') {
    scope(['左方唯一索引', summary.match.leftIndex]);
    scope(['右方唯一索引', summary.match.rightIndex]);
  }
  scope(['左表行数', String(summary.leftRows)]);
  scope(['右表行数', String(summary.rightRows)]);
  for (const status of [...differenceTypes, 'same'] as const) {
    scope(['全表 · ' + comparisonLabels[status], String(remaining[status])]);
  }
  scope(['命中记录数', String(matched)]);
  scope(['忽略列', JSON.stringify(summary.ignored)]);
  if (mapping.kind!=='partial') scope(['未参与对比的列数', String(summary.excluded.length + summary.ignored.length)]);
  scope(['明细规则', '每个差异字段一行，单侧记录列出全部参与对比的字段。']);

  const seen = new Set<string>();
  let closed = false;
  function append(row: ComparedRow) {
    const { status, different } = row;
    ensure(status === 'changed' || status === 'left' || status === 'right');
    ensure((mode === 'differences' || mode === status) && remaining[status] > 0 && seen.size < matched);
    ensure((status === 'right' ? row.left === undefined : !!row.left) &&
      (status === 'left' ? row.right === undefined : !!row.right));
    ensure(rowId(row.key,keys)===rowId(row.left??row.right!,keys));
    const identity = codec.id(row.key,status==='right'?'right':'left');
    ensure(Object.keys(row.key).length === keys.length && !seen.has(identity));
    for (const name of ['left','right'] as const) {
      const side=row[name];
      if (!side) continue;
      ensure(codec.id(side,name) === identity && fields.every(f => Object.hasOwn(side, f)));
    }
    const delta: string[] = [];
    for (const f of fields) {
      const rule=conversions.get(f);
      const l = row.left && encode(rule ? rule.left(row.left[f]) : row.left[f]);
      const r = row.right && encode(rule ? rule.right(row.right[f]) : row.right[f]);
      if (status === 'changed' && l !== r) delta.push(f);
    }
    ensure(Array.isArray(different) && JSON.stringify(different) === JSON.stringify(delta) &&
      (status !== 'changed' || delta.length));
    // Use only the public comparison projection, never enumerate private row identities.
    const key = '{' + keys.map(k => JSON.stringify(k) + ':' + losslessJson(row.key[k])).join(',') + '}';
    const rightKey=codec.rules.size && row.right
      ? '{'+keys.map(k=>JSON.stringify(targets.get(k)!)+':'+losslessJson(row.right![k])).join(',')+'}' : '';
    const detail = status === 'changed' ? delta : fields;
    for (const field of detail.length ? detail : [undefined]) {
      write([comparisonLabels[status], key, field ?? '（仅匹配键）',
        ...cell(row.left, field), ...cell(row.right, field), a, b,
        ...(targets.size?[field===undefined?'（仅匹配键）':targets.get(field)!]:[]),
        ...(codec.rules.size?[rightKey]:[])]);
    }
    seen.add(identity);
    remaining[status]--;
  }
  return {
    add(row: ComparedRow) {
      ensure(!closed);
      closed = true;
      safely(() => append(row));
      closed = false;
    },
    finish() {
      ensure(!closed);
      closed = true;
      ensure(seen.size === matched);
      seen.clear();
      return safely(book.finish);
    },
  };
}
