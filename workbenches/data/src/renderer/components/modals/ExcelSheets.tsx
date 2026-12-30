import { useLayoutEffect, useRef, useState } from 'react';
import type { ExcelColumnLink, ImportPreview, ImportReview, ImportSource, ImportWorkbook } from '@host/src/shared/types/workspace';
import { excelColumnOrder, excelNameKey } from '../../../shared/utils/importMapping';
import { Alert, Button, DialogBody, DialogFooter, Select } from '@host/src/renderer/design-system/index';

const text = (value: unknown) => typeof value === 'string' && !!value.trim();
const validName = (name: string) => text(name) && !!excelNameKey(name) && name.length <= 31 && !/[\0-\x1f\ufffd]/.test(name);
const same = (a: string[], b: string[]) => a.length === b.length && a.every((v, i) => v === b[i]);

export const excelLocation = ({ sheet, row }: ImportSource) => sheet + ' · 第 ' + row + ' 行';

export function validWorkbook(book: ImportWorkbook) {
  return text(book.token) && Array.isArray(book.sheets) && book.sheets.length > 1 && book.sheets.length <= 64 &&
    Array.from(book.sheets).every(s => s && validName(s.name) && Number.isSafeInteger(s.rows) && s.rows >= 0 && s.rows <= 10000 &&
      Array.isArray(s.headers) && s.headers.length <= 128 && Array.from(s.headers).every(h => text(h) && !!excelNameKey(h)) &&
      new Set(s.headers.map(excelNameKey)).size === s.headers.length) &&
    new Set(book.sheets.map(s => excelNameKey(s.name))).size === book.sheets.length;
}

// A position is a selection ID for the entire batch. Each sheet restarts at row 2.
export function validExcelRows(preview: ImportPreview, book?: ImportWorkbook, review?: ImportReview,
  request?: string[], requestedLinks?: ExcelColumnLink[]) {
  const { selectedSheets: names, total } = preview;
  if (!text(preview.token) || !Array.isArray(names) || !names.length || !names.every(validName) ||
      !Number.isSafeInteger(total) || total < 1 || total > 10000 || !Array.isArray(preview.mapping) ||
      (request && !same(request, names)) || (review && !text(review.token))) return false;
  const fields = preview.mapping.map(m => m?.source);
  if (!fields.length || fields.length > 128 || !fields.every(text) || new Set(fields.map(excelNameKey)).size !== fields.length) return false;
  const sheets = book ? book.sheets.filter(s => names.includes(s.name)) : [{ name: names[0], rows: total }];
  if (!same(sheets.map(s => s.name), names) || sheets.reduce((n, sheet) => n + sheet.rows, 0) !== total) return false;
  if (book) {
    const selected = book.sheets.filter(s => names.includes(s.name));
    if (!selected.length || !same(selected[0].headers, fields) || selected.some(s => !s.rows) ||
        !Array.isArray(preview.columnLinks)) return false;
    const links = preview.columnLinks;
    try { excelColumnOrder(selected, links); } catch { return false; }
    if (request && (!requestedLinks || requestedLinks.length !== links.length ||
        requestedLinks.some(({sheet,header,source},i) => links[i].sheet !== sheet ||
          links[i].header !== header || links[i].source !== source))) return false;
  } else if (Object.hasOwn(preview,'columnLinks')) return false;
  const rows = review ? review.rows : preview.sample;
  if (!Array.isArray(rows) || rows.length !== (review ? total : Math.min(5, total))) return false;
  let index = 0;
  for (const sheet of sheets) {
    for (let i = 0; i < sheet.rows && index < rows.length; i++, index++) {
      const row = rows[index];
      if (row?.position !== index + 2 || row.source?.sheet !== sheet.name || row.source.row !== i + 2) return false;
    }
  }
  return true;
}

function ColumnChoices({name, options, missing, sources, busy, update}: {
  name: string; options: string[]; missing: string[]; busy: boolean;
  sources?: Map<string, string>; update: (next: Map<string, string>) => void;
}) {
  const used = new Set(sources?.values());
  return <fieldset className="space-y-2 min-w-0">
    <legend className="font-semibold">{name}</legend>
    {missing.map(header => <label key={header} className="grid grid-cols-2 items-center gap-2">
      <span>{header}</span>
      <Select size="sm" aria-label={name + ' 中对应「' + header + '」的列'} disabled={busy}
        value={sources?.get(header) ?? ''} className="w-full min-w-0"
        onChange={event => {
          const copy = new Map(sources);
          if (event.target.value) copy.set(header, event.target.value);
          else copy.delete(header);
          update(copy);
        }}>
        <option value="">选择来源列</option>
        {options.map(source => <option key={source} value={source}
          disabled={source !== sources?.get(header) && used.has(source)}>{source}</option>)}
      </Select>
    </label>)}
  </fieldset>;
}

interface Props {
  book: ImportWorkbook;
  file: string;
  busy: boolean;
  cancel: () => void;
  reset: () => void;
  preview: (names: string[], links: ExcelColumnLink[]) => void;
}

export function ExcelSheets({ book, file, busy, cancel, reset, preview }: Props) {
  const [checked, setChecked] = useState(new Set<string>());
  const [choices, setChoices] = useState(new Map<string, Map<string, string>>());
  const [active, setActive] = useState('');
  const heading = useRef<HTMLHeadingElement>(null);
  useLayoutEffect(() => { heading.current?.focus(); }, []);
  const selected = book.sheets.filter(s => checked.has(s.name));
  const total = selected.reduce((n, s) => n + s.rows, 0);
  const reference = selected[0];
  const issue = selected.some(s => s.headers.length !== reference.headers.length) ? '所选工作表列数不同，请分开核对或先统一列数。'
    : total > 10000 ? '所选工作表合计不能超过 10,000 条，请减少选择。' : '';
  const different = selected.slice(1).filter(s => !same(s.headers, reference.headers));
  const links: ExcelColumnLink[] = [];
  const groups = different.map(sheet => {
    const options = sheet.headers.filter(h => !reference.headers.includes(h));
    const missing = reference.headers.filter(h => !sheet.headers.includes(h));
    for (const header of missing) links.push({sheet:sheet.name, header, source:choices.get(sheet.name)?.get(header) ?? ''});
    return {sheet, options, missing, left:missing.filter(header => !choices.get(sheet.name)?.has(header)).length};
  }).filter(group => group.missing.length > 0);
  const selectedGroup = groups.find(group => group.sheet.name === active) ?? groups[0];
  const pending = links.filter(link => !link.source).length;
  return <>
    <DialogBody>
      <div className="cbui-stack text-[13px]">
        <div className="cbui-row">
          <span className="flex-1 min-w-24 truncate" title={file}>{file}</span>
          <Button size="sm" disabled={busy} onClick={reset}>重新选择文件</Button>
        </div>
        <h3 tabIndex={-1} ref={heading} className="font-semibold">选择工作表</h3>
        <p>按列名合并，列顺序可以不同。匹配键在所选表中重复时，相关记录都不更新。</p>
        <div className="max-h-[45vh] overflow-auto">
          <table className="cbui-table table-fixed break-all" aria-label="工作表">
            <thead className="sticky top-0"><tr><th className="w-2/5">工作表</th><th className="w-20">记录数</th><th>表头</th></tr></thead>
            <tbody>{book.sheets.map(({ name, rows, headers }) => (
              <tr key={name}>
                <td><label className="flex items-start gap-2">
                  <input type="checkbox" aria-label={'选择工作表 ' + name} checked={checked.has(name)}
                    disabled={busy || !headers.length || !rows}
                    onChange={event => {
                      const next = new Set(checked);
                      if (event.target.checked) next.add(name); else next.delete(name);
                      // Changing the reference invalidates every explicit choice.
                      const first = book.sheets.find(sheet => next.has(sheet.name));
                      if (first !== reference) { setChoices(new Map()); setActive(''); }
                      else if (!next.has(name)) setChoices(current => {
                        const kept = new Map(current);
                        kept.delete(name);
                        return kept;
                      });
                      setChecked(next);
                    }} />
                  <span className="min-w-0">{name}</span>
                </label></td>
                <td>{rows.toLocaleString('zh-CN')}</td>
                <td><div className="max-h-24 overflow-auto">{!headers.length ? '空表或表头无效，无法选择'
                  : !rows ? '仅有表头，暂无数据' : headers.join('、')}</div></td>
              </tr>
            ))}</tbody>
          </table>
        </div>
        <p role="status">已选 {selected.length} / {book.sheets.length} 张工作表 · 共 {total.toLocaleString('zh-CN')} 条记录</p>
        {issue && <Alert tone="danger">{issue}</Alert>}
        {!issue && !!different.length && <section className="space-y-2 break-all" aria-label="工作表列对应">
          <p>以「{reference.name}」的列名为准，同名列已自动对齐。{pending > 0 && '还有 ' + pending + ' 列需要选择来源。'}</p>
          {groups.length>1 && <Select size="sm" aria-label="待核对工作表" className="w-full" disabled={busy}
            value={selectedGroup.sheet.name} onChange={event=>setActive(event.target.value)}>
            {groups.map(({sheet,left})=><option key={sheet.name} value={sheet.name}>
              {sheet.name} · {left ? left + ' 列待选' : '已选齐'}
            </option>)}
          </Select>}
          {selectedGroup && <ColumnChoices key={selectedGroup.sheet.name} name={selectedGroup.sheet.name}
            options={selectedGroup.options} missing={selectedGroup.missing} busy={busy}
            sources={choices.get(selectedGroup.sheet.name)}
            update={next => setChoices(new Map(choices).set(selectedGroup.sheet.name, next))} />}
        </section>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button disabled={busy} onClick={cancel}>取消</Button>
      <Button variant="primary" busy={busy} disabled={!total || !!issue || !!pending}
        onClick={() => preview(selected.map(s => s.name), links)}>预览所选工作表</Button>
    </DialogFooter>
  </>;
}
