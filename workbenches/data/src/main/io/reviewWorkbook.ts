import type { ImportDifference, ImportMatch, ImportReview, ImportSelection } from '@host/src/shared/types/workspace';
import { reviewLabels } from '../../shared/utils/importMapping';
import { textWorkbook, WorkbookError } from './textWorkbook';

function valueType(value: unknown) {
  if (value === null) return '数据库 NULL';
  if (value === '') return '空字符串';
  if (typeof value === 'string') return '文本';
  if (typeof value === 'boolean') return '布尔';
  if (typeof value === 'number' && Number.isFinite(value)) return '数字';
  throw new WorkbookError('存在无法无损导出的字段值，未生成报告。');
}

// CSV reviews can be much larger than a page. Share the same detail layout
// without assembling the whole review or passing any private row identities.
export function reviewRowWriter(book: ReturnType<typeof textWorkbook>, match: ImportMatch,
    selected: ReadonlyMap<number, ReadonlySet<string>>, source?: string[] | 'xlsx', grouped=false) {
  const csvKeys = Array.isArray(source) ? source : undefined;
  const excel = source === 'xlsx';
  const write = book.worksheet('差异报告', [12, 16, 38, 22, 32, 32, 14, 38, ...(csvKeys ? [16, 16] : []),
    ...(excel || grouped ? [30] : [])]);
  const add = (values: unknown[]) => write(values.map(value =>
    value === null ? 'NULL' : value === undefined ? '' : value === '' ? '""' :
      csvKeys && Object.is(value, -0) ? '-0' : String(value)));
  const title = match.kind === 'primary' ? '主键' : '业务键 · ' + match.index;
  add(['源行号', '状态', title, '差异字段', '数据库旧值', '文件拟写值', '勾选更新', '说明',
    ...(csvKeys ? ['旧值类型', '拟写值类型'] : []), ...(excel ? ['源工作表'] : grouped ? ['源文件'] : [])]);
  return (row: ImportDifference) => {
    const keys = (csvKeys ?? Object.keys(row.matchValues)).map(key => {
      const value = Object.hasOwn(row.matchValues, key) ? row.matchValues[key] : undefined;
      return key + '=' + (JSON.stringify(value) ?? '缺失');
    }).join('、');
    if (excel !== !!row.source) throw new WorkbookError('工作表来源不完整，请重新核对。');
    if (grouped !== !!row.csvSource) throw new WorkbookError('CSV 来源不完整，请重新核对。');
    const origin = row.source ? [row.source.sheet] : row.csvSource ? [row.csvSource.file] : [];
    const common = [row.csvSource?.row ?? row.source?.row ?? row.position, reviewLabels[row.status], keys];
    if (!row.cells.length) add([...common, undefined, undefined, undefined, '否', row.reason,
      ...(csvKeys ? [undefined, undefined] : []), ...origin]);
    for (const cell of row.cells) {
      const marked = row.status === 'changed' && selected.get(row.position)?.has(cell.field);
      add([...common, cell.field, cell.original, cell.proposed, marked ? '是' : '否', row.reason,
        ...(csvKeys ? [valueType(cell.original), valueType(cell.proposed)] : []), ...origin]);
    }
  };
}

export function reviewWorkbook(review: ImportReview, selection: ImportSelection[]) {
  const selected = new Map(selection.map(item => [item.position, new Set(item.fields)]));
  const book = textWorkbook();
  const write = reviewRowWriter(book, review.match, selected, review.rows.some(row=>!!row.source) ? 'xlsx' : undefined);
  for (const row of review.rows) write(row);
  return book.finish();
}
