import type {SqlDialect} from '@host/src/shared/utils/sqlUtils';
import {formatCellValue} from '@host/src/shared/utils/formatters';

type Row = Record<string,unknown>;
export type ResultSort = { name: string; direction: 1 | -1 };
const collator = new Intl.Collator(undefined, {numeric:true});

export function resultOrder(rows: Row[], filter: string, sort?: ResultSort) {
  const search = filter.toLocaleLowerCase();
  const order: number[] = [];
  rows.forEach((row, i) => {
    if (!search || Object.values(row).some(v =>
      (v == null ? 'null' : formatCellValue(v).text.toLocaleLowerCase()).includes(search))) order.push(i);
  });
  if (sort) order.sort((i,j) => {
    const a = rows[i][sort.name], b = rows[j][sort.name];
    if (a == null || b == null) return Number(a == null) - Number(b == null);
    return sort.direction * (typeof a === 'number' && typeof b === 'number' ? a-b : collator.compare(String(a),String(b)));
  });
  return order;
}

export const rowHeight = 28;
export function resultSlice(length: number, top: number, height: number) {
  const visible = Math.max(1, Math.ceil(height / rowHeight));
  const line = Math.min(Math.floor(top / rowHeight), Math.max(0, length - visible));
  return { start: Math.max(0, line - 8), end: Math.min(length, line + visible + 8) };
}

interface Step { operation:string; target:string; estimate?:string; notes:string; depth:number; scan:boolean }

/** Only describe fields actually returned by the database. Keep the raw plan available. */
export function explainRows(dialect: SqlDialect, rows: Row[]): Step[] {
  if (dialect === 'mysql' || dialect === 'oceanbase') {
    if (!rows.every(r => 'type' in r && 'table' in r)) return [];
    return rows.map(r => ({
      operation:String(r.type ?? r.select_type ?? ''), target:String(r.table ?? ''), scan:r.type === 'ALL',
      notes:[r.key != null ? '索引 ' + r.key : '', r.Extra].filter(Boolean).join(' · '),
      estimate:r.rows == null ? undefined : String(r.rows), depth:0,
    }));
  }
  if (dialect === 'sqlite') {
    const parents = new Map(rows.map(r => [r.id,r.parent]));
    if (!rows.every(r => typeof r.detail === 'string')) return [];
    return rows.map(r => {
      let depth = 0;
      for (let p = r.parent; parents.has(p) && depth < 24; p = parents.get(p)) depth++;
      const [operation,...rest] = String(r.detail).split(' ');
      return {operation,target:rest.join(' '),scan:operation==='SCAN',notes:'',depth};
    });
  }
  if (['postgresql','kingbase','opengauss'].includes(dialect)) {
    if (!rows.every(r => typeof r['QUERY PLAN'] === 'string')) return [];
    const levels:number[]=[];
    return rows.map(r => {
      const line = String(r['QUERY PLAN']);
      const indent = line.search(/\S/);
      while (levels.length && levels[levels.length-1] >= indent) levels.pop();
      const depth = levels.length;
      levels.push(indent);
      const text = line.trim().replace(/^->\s*/, '');
      const pos = text.indexOf('  (cost=');
      const operation = pos === -1 ? text : text.slice(0,pos);
      const notes = pos === -1 ? '' : text.slice(pos+2);
      return {operation, target:'', depth, scan:/^(Parallel )?Seq Scan\b/.test(operation),
        estimate:notes.match(/\brows=(\d+)/)?.[1],notes};
    });
  }
  return [];
}
