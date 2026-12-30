import type { ColumnMeta } from '@host/src/shared/types/database';
import type { ExcelColumnLink, ImportDifference, ImportMapping, ImportPreview, ImportSheet } from '@host/src/shared/types/workspace';

// Use this key only for ambiguity checks. Source labels and lookups retain
// the original workbook spelling, including whitespace.
export const excelNameKey = (text: string) => text.normalize('NFKC')
  .replace(/[\u200b-\u200f\u202a-\u202e\u2060\u2066-\u2069\ufeff]/g, '')
  .trim().replace(/\s+/g, ' ').toUpperCase();

// The workbook order determines the reference layout, independently of click order.
// Never infer aliases by position, NFKC, casing or an identical-looking display label.
export function excelColumnOrder(sheets: ImportSheet[], links: ExcelColumnLink[]) {
  const invalid = '工作表表头对应关系无效，请核对列名并为每列选择唯一来源。';
  if (!sheets.length || !Array.isArray(links) || links.length > 63 * 128 ||
      Object.keys(links).length !== links.length) throw Error(invalid);
  const reference = sheets[0].headers;
  let next = 0;
  const result = sheets.map(sheet => {
    const columns = new Map(sheet.headers.map((header, i) => [header, i]));
    if (!reference.length || reference.length !== sheet.headers.length || columns.size !== reference.length)
      throw Error('工作表「' + sheet.name + '」表头列数或名称有误，请核对后再选择。');
    const order = reference.map(header => {
      const fixed = columns.get(header);
      if (fixed !== undefined) return fixed;
      const link = links[next++];
      if (!link || typeof link !== 'object' || Array.isArray(link) || Object.keys(link).length !== 3 ||
          link.sheet !== sheet.name || link.header !== header || !columns.has(link.source)) throw Error(invalid);
      return columns.get(link.source)!;
    });
    if (new Set(order).size !== order.length) throw Error(invalid);
    return order;
  });
  if (next !== links.length) throw Error(invalid);
  return result;
}

export const reviewLabels: Record<ImportDifference['status'], string> = {
  changed: '有差异', unchanged: '无变化', unmatched: '未匹配', duplicate: '重复匹配键',
  missing: '缺少匹配键', conflict: '冲突', invalid: '无效值',
};

export const importConversions = {
  preserve: '保留原值',
  text: '转为文本',
  integer: '转为整数',
  'empty-null': '空字符串转 NULL',
  'empty-default': '空字符串用默认值',
} as const;

export function checkMapping(mapping: ImportMapping[], sources: string[], columns?: ColumnMeta[]) {
  const remaining = new Set(sources);
  const used = new Set<string>();
  if (!Array.isArray(mapping)) throw new Error('请确认字段映射。');
  for (const { source, target, conversion } of mapping) {
    if (!remaining.delete(source) || !Object.hasOwn(importConversions, conversion)) {
      throw new Error('字段映射包含未知字段、重复字段或不支持的转换。');
    }
    if (target === null) continue;
    if (typeof target !== 'string' || !target.trim() || (columns && !columns.some(c => c.name === target))) {
      throw new Error(`请为「${source}」选择目标字段或明确跳过。`);
    }
    if (used.has(target)) throw new Error(`目标字段「${target}」重复。`);
    used.add(target);
  }
  if (remaining.size || !used.size) throw new Error('请核对全部源字段并保留至少一个目标字段。');
}

export function checkUpdateFields(mapping: ImportMapping[], columns: ColumnMeta[], businessColumns?:string[]) {
  const primary = columns.filter(col => col.primaryKey).map(col => col.name);
  if (!primary.length) throw new Error('表缺少主键，无法核对已有记录。');
  const keys=businessColumns??primary;
  const targets = mapping.flatMap(({ target }) => target === null ? [] : [target]);
  if (businessColumns) {
    if(!keys.length || !keys.every(key=>targets.includes(key))) throw Error('请映射完整业务键 '+keys.join('、'));
    if(primary.some(k=>!keys.includes(k) && targets.includes(k))) throw Error('按业务键核对时不能修改主键，请明确跳过主键字段。');
    if(mapping.some(m=>m.target!==null && keys.includes(m.target) && !['preserve','text'].includes(m.conversion)))
      throw Error('业务键请保留原值或转为文本，避免改变编号。');
  } else if (!keys.every(key => targets.includes(key))) throw new Error('请映射完整主键 ' + keys.join('、'));
  const fields = targets.filter(name => !keys.includes(name));
  if (!fields.length) throw new Error('请映射至少一个可更新的非键字段。');
  return { keys, fields };
}

export function checkCsvMapping(mapping: ImportMapping[], sources: string[], columns: ColumnMeta[]) {
  checkMapping(mapping,sources,columns);
  const keys=columns.filter(c=>c.primaryKey).map(c=>c.name);
  const fields=mapping.flatMap(m=>m.target===null?[]:[m.target]);
  if (!keys.length || keys.some(k=>!fields.includes(k))) throw Error('大文件严格追加需要映射完整主键。');
  if (mapping.some(m=>m.conversion==='empty-default')) throw Error('严格追加每一行必须写入相同字段，不能按行省略空值。');
  for(const col of columns) {
    if(!col.autoIncrement && !col.nullable && col.defaultValue===null && !fields.includes(col.name))
      throw Error('请映射必填字段「'+col.name+'」。');
  }
  return {keys,fields};
}

export function mapCsvRow(row: ImportPreview['sample'][number],mapping: ImportMapping[],columns: ColumnMeta[],keys:string[]) {
  const record=mapImportRow(row,mapping,columns);
  if (keys.some(name=>!Object.hasOwn(record,name) || record[name]==null || !String(record[name]).trim()))
    throw Error('第 '+row.position+' 行主键不能为空。');
  return record;
}

export function convertImportValue(value: unknown, conversion: ImportMapping['conversion']): unknown {
  if (value === undefined || value === null) return value;
  switch (conversion) {
    case 'preserve': return value;
    case 'empty-null': return value === '' ? null : value;
    case 'empty-default': return value === '' ? undefined : value;
    case 'text': return typeof value === 'object' ? JSON.stringify(value) : String(value);
    case 'integer':
      if ((typeof value === 'string' && /^[+-]?\d+$/.test(value) || typeof value === 'number')
          && Number.isSafeInteger(Number(value))) return Number(value);
      throw new Error('无法无损转为安全整数');
    default: throw new Error('不支持的转换。');
  }
}

export function mapImportRow(row: ImportPreview['sample'][number], mapping: ImportMapping[], columns?: ColumnMeta[]) {
  const values: [string, unknown][] = [];
  for (const { source, target, conversion } of mapping) {
    if (target === null || !Object.hasOwn(row.values, source)) continue;
    try {
      const value = convertImportValue(row.values[source], conversion);
      if (value !== undefined) values.push([target, value]);
    } catch (err) {
      throw new Error(`第 ${row.position} 行「${source}」${err instanceof Error ? err.message : String(err)}。`);
    }
  }
  if (!values.length) throw new Error(`第 ${row.position} 行没有可写入的字段。`);
  const result = Object.fromEntries(values);
  for (const col of columns ?? []) {
    if (col.nullable || col.autoIncrement) continue;
    if (result[col.name] === null || (!Object.hasOwn(result, col.name) && col.defaultValue === null)) {
      throw new Error(`第 ${row.position} 行缺少必填字段「${col.name}」或其值为 NULL。`);
    }
  }
  return result;
}
