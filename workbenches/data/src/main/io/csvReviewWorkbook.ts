import type { CsvReviewFilter, CsvReviewPage, ImportDifference, ImportMatch } from '@host/src/shared/types/workspace';
import { reviewLabels } from '../../shared/utils/importMapping';
import { reviewRowWriter } from './reviewWorkbook';
import { textWorkbook, WorkbookError } from './textWorkbook';

type Summary = { keys: string[]; match: ImportMatch; counts: CsvReviewPage['counts']; filter: CsvReviewFilter; grouped?:boolean };
type Selected = ReadonlyMap<number, ReadonlySet<string>>;

export function csvReviewWorkbook({ keys, match, counts, filter, grouped }: Summary, selected: Selected) {
  const book = textWorkbook();
  const write = reviewRowWriter(book, match, selected, keys, grouped);
  const scope = book.worksheet('对比范围', [24, 76]);
  const statuses = Object.keys(reviewLabels) as ImportDifference['status'][];
  const total = statuses.reduce((sum, status) => sum + counts[status], 0);
  const remaining = { ...counts };
  let last = 0, records = 0, markedRows = 0, markedFields = 0;

  function add(row: ImportDifference) {
    if (row.position <= last || (filter !== 'all' && row.status !== filter) || !(remaining[row.status] > 0)) {
      throw new WorkbookError('CSV 核对结果与筛选范围不符，请重新核对。');
    }
    const fields = selected.get(row.position);
    if (fields) {
      markedRows++;
      markedFields += fields.size;
    }
    write(row);
    last = row.position;
    records++;
    remaining[row.status]--;
  }

  function finish() {
    if (records !== (filter === 'all' ? total : counts[filter])) {
      throw new WorkbookError('CSV 核对结果不完整，未生成报告。');
    }
    scope(['项目', '范围']);
    scope(['总记录数', String(total)]);
    scope(['筛选条件', filter === 'all' ? '全部' : reviewLabels[filter]]);
    scope(['导出记录数', String(records)]);
    for (const status of statuses) scope(['全文件 · ' + reviewLabels[status], String(counts[status])]);
    scope(['匹配方式', match.kind === 'primary' ? '主键' : '业务键']);
    scope(['匹配字段', JSON.stringify(keys)]);
    if (match.kind === 'unique') scope(['唯一索引', match.index]);
    scope(['全文件勾选行数', String(selected.size)]);
    scope(['全文件勾选字段数', String([...selected.values()].reduce((sum, fields) => sum + fields.size, 0))]);
    scope(['导出范围勾选行数', String(markedRows)]);
    scope(['导出范围勾选字段数', String(markedFields)]);
    scope(['勾选说明', '勾选仅记录核对时的选择，不代表已更新。每行的勾选字段分别计数。']);
    return book.finish();
  }

  return { add, finish };
}
