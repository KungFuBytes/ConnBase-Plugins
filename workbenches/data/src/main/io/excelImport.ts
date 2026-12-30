import { unzipSync } from 'fflate';
import readXlsxFile, { type Cell } from 'read-excel-file/universal-single-thread';
import type { ExcelColumnLink, ImportPreview, ImportSheet } from '@host/src/shared/types/workspace';
import { excelColumnOrder, excelNameKey } from '../../shared/utils/importMapping';

export const maxWorkbookBytes = 8 * 1024 * 1024;
const maxInflated = 32 * 1024 * 1024;
const maxRows = 10_000;
const maxColumns = 128;
const maxSheets = 64;
const invalid = 'Excel 工作表结构或引用无效。';
const bounds = 'Excel 每张工作表最多支持 10,000 条数据和 128 列。';
type ExcelCell = Cell<{ literal: string }>;
const at = (sheet: string, row: number) => '工作表「' + sheet + '」第 ' + row + ' 行';

// Only inspect structural attributes here. The XLSX reader decodes sheet names and cell contents.
function attribute(tag: string, name: string) {
  let value: string | undefined;
  for (const [, key, quoted] of tag.matchAll(/\s([^\s=]+)\s*=\s*("[^"]*"|'[^']*')/g)) {
    if (key.startsWith('xmlns:') || key.split(':').at(-1) !== name) continue;
    if (value !== undefined) throw new Error(invalid);
    value = quoted.slice(1, -1);
  }
  return value;
}

function coordinate(address: string) {
  const ref = /^([A-Z]{1,3})([1-9]\d{0,4})$/.exec(address);
  if (!ref) throw new Error(bounds);
  const column = [...ref[1]].reduce((n, c) => n * 26 + c.charCodeAt(0) - 64, 0);
  if (column > maxColumns || +ref[2] > maxRows + 1) throw new Error(bounds);
  return { column, row: +ref[2] };
}

function inspectWorksheet(xml: string, sheet: string) {
  if (/<(?:[^\s<>/:]+:)?mergeCell\b/.test(xml)) throw new Error('请先取消工作表「' + sheet + '」的合并单元格。');
  // The reader pads each row to the widest column, including gaps between sparse coordinates.
  let row = 0, column = 0, width = 0, implicitRow = false;
  for (const [tag, type] of xml.matchAll(/<(?:[^\s<>/:]+:)?(row|c|dimension|f)(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
    if (type === 'f') throw new Error(at(sheet, row) + '含公式，请粘贴为值。');
    if (type === 'dimension') {
      for (const ref of (attribute(tag, 'ref') ?? '').split(':')) coordinate(ref);
      continue;
    }
    const address = attribute(tag, 'r');
    if (type === 'row') {
      implicitRow = address === undefined;
      const index = address === undefined ? row + 1 : Number(address);
      if ((address !== undefined && !/^[1-9]\d{0,4}$/.test(address)) || index <= row || index > maxRows + 1) {
        throw new Error(bounds);
      }
      row = index;
      column = 0;
    } else {
      const cell = address === undefined ? { row, column: column + 1 } : coordinate(address);
      if (implicitRow && !column && cell.row >= row) row = cell.row;
      const kind = attribute(tag, 't');
      if (kind === 'str' || kind === 'e') throw new Error(at(sheet, row) + '含公式或错误值，请粘贴为值。');
      if (kind?.includes('&')) throw new Error(invalid);
      if (!row || cell.row !== row || cell.column <= column || cell.column > maxColumns) throw new Error(bounds);
      column = cell.column;
      width = Math.max(width, column);
    }
  }
  return { rows: Math.max(0, row - 1), width };
}

// Comments and CDATA can contain literal XML examples. Only inspect structural
// tags outside them, without modifying the archive passed to the XLSX reader.
function structuralXml(xml: string) {
  const start = /<!--|<!\[CDATA\[/g;
  const chunks: string[] = [];
  let offset = 0, match;
  while ((match = start.exec(xml))) {
    const end = xml.indexOf(match[0] === '<!--' ? '-->' : ']]>', start.lastIndex);
    if (end === -1) throw new Error(invalid);
    chunks.push(xml.slice(offset, match.index));
    start.lastIndex = offset = end + 3;
  }
  return chunks.length ? chunks.join(' ') + ' ' + xml.slice(offset) : xml;
}

function inspectArchive(bytes: Buffer) {
  if (bytes.length > maxWorkbookBytes) throw new Error('Excel 文件不能超过 8 MiB。');
  let expanded = 0;
  const paths = new Set<string>();
  const files = unzipSync(bytes, {
    filter(file) {
      expanded += file.originalSize;
      if (paths.size >= 512 || expanded > maxInflated || paths.has(file.name) ||
          file.name.includes('..') || file.name.includes('\\') || file.name.startsWith('/')) {
        throw new Error('Excel 文件结构异常或解压后超过 32 MiB。');
      }
      paths.add(file.name);
      return /\.xml(?:\.rels)?$/i.test(file.name);
    },
  });
  const parts = new Map<string, string>();
  for (const [path, data] of Object.entries(files)) {
    const xml = structuralXml(new TextDecoder('utf-8', { fatal: true }).decode(data));
    if (/<!DOCTYPE|<!ENTITY/i.test(xml)) throw new Error('Excel 不支持外部实体。');
    if (path === 'xl/workbook.xml' || path === 'xl/_rels/workbook.xml.rels' ||
        /<(?:[^\s<>/:]+:)?(?:worksheet|sheetData)\b/.test(xml)) parts.set(path, xml);
  }
  const workbook = parts.get('xl/workbook.xml'), relations = parts.get('xl/_rels/workbook.xml.rels');
  if (!workbook || !relations) throw new Error(invalid);
  parts.delete('xl/workbook.xml');
  parts.delete('xl/_rels/workbook.xml.rels');
  // ZIP order and sheetId are unrelated to tab order. Follow workbook relationships so
  // even explicit blank rows at the end (trimmed by the reader) keep their original positions.
  const targets = new Map<string, string>();
  for (const [tag] of relations.matchAll(/<(?:[^\s<>/:]+:)?Relationship\b(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
    if (!attribute(tag, 'Type')?.endsWith('/worksheet')) continue;
    const id = attribute(tag, 'Id'), target = attribute(tag, 'Target');
    if (!id || !target || targets.has(id) || attribute(tag, 'TargetMode') === 'External') throw new Error(invalid);
    targets.set(id, target.startsWith('/') ? target.slice(1) : 'xl/' + target);
  }
  const counts: number[] = [];
  let cells = 0;
  for (const [tag] of workbook.matchAll(/<(?:[^\s<>/:]+:)?sheet(?=[\s/>])(?:[^<>"']|"[^"]*"|'[^']*')*>/g)) {
    if ((attribute(tag, 'state') ?? 'visible') !== 'visible') throw new Error('Excel 包含隐藏工作表，请先取消隐藏。');
    if (counts.length >= maxSheets) throw new Error('Excel 最多支持 64 张工作表。');
    const path = targets.get(attribute(tag, 'id') ?? '');
    if (!path || !parts.has(path)) throw new Error(invalid);
    const { rows, width } = inspectWorksheet(parts.get(path)!, attribute(tag, 'name') ?? '');
    cells += rows * Math.max(1, width);
    if (cells > maxRows * maxColumns) throw new Error('Excel 工作簿展开后数据区超过 1,280,000 个单元格。');
    counts.push(rows);
    parts.delete(path);
  }
  if (!counts.length || parts.size) throw new Error(invalid);
  return counts;
}

// A numeric value of 7 might be displayed as SKU-7, or 000007. Do not
// mistake decimal places, grouping, exponents or currency symbols for IDs.
function unsafeNumberFormat(format?: string) {
  if (!format) return false;
  let section = 0, zeros = 0, integer = true;
  for (const [token, quoted, escaped, fill] of format.matchAll(/"([^"]*)"|\\(.)|\*(.)|_.|\[[^\]]*\]|General|E[+-]|./giu)) {
    if (token === ';') {
      if (++section === 3) break; // The fourth section applies only to text.
      zeros = 0;
      integer = true;
      continue;
    }
    const literal = quoted ?? escaped ?? fill;
    if (literal !== undefined) {
      if (!/^[\s\p{Sc}()]*$/u.test(literal) && !(section && /^[\s+-]+$/.test(literal))) return true;
    } else if (token === '.' || /^E[+-]$/i.test(token)) integer = false;
    else if (token === '0') {
      if (integer && ++zeros > 1) return true;
    } else if (/^[\p{L}\p{N}]$/u.test(token)) return true;
  }
  return false;
}

class ExcelValueError extends Error {}

function cellValue(cell: ExcelCell | undefined, sheet: string, row: number) {
  if (cell?.formula !== undefined) throw new Error(at(sheet, row) + '含公式，请粘贴为值。');
  const value = cell?.value;
  if (value instanceof Date) {
    if (!Number.isFinite(value.getTime())) throw new ExcelValueError(at(sheet, row) + '日期无效。');
    return value.toISOString().replace(/T00:00:00\.000Z$/, '');
  }
  if (value && typeof value === 'object') {
    const { literal } = value;
    const digits = literal.split(/[eE]/)[0].replace(/[-+.]/g, '').replace(/^0+/, '');
    if (digits.length > 15 || !Number.isFinite(Number(literal)) ||
        (Number.isInteger(Number(literal)) && !Number.isSafeInteger(Number(literal))) ||
        unsafeNumberFormat(cell.format)) {
      throw new ExcelValueError(at(sheet, row) + '数字精度或显示格式不可靠，请将编号和高精度金额改为文本。');
    }
    return literal;
  }
  return value ?? '';
}

export async function readExcelWorkbook(bytes: Buffer, selection?: string[], columnLinks: ExcelColumnLink[] = []): Promise<{
  sheets: ImportSheet[]; selectedSheets: string[]; rows: ImportPreview['sample'];
}> {
  const counts = inspectArchive(bytes);
  const book = await readXlsxFile(bytes, { detailed: true, trim: false, parseNumber: literal => ({ literal }) });
  if (book.length !== counts.length) throw new Error(invalid);
  const names = new Set<string>();
  const sheets = book.map(({ sheet: name, cells, mergedCells }, i): ImportSheet => {
    const key = excelNameKey(name);
    if (!key || name.length > 31 || /[\0-\x1f\ufffd]/.test(name) || names.has(key)) {
      throw new Error('Excel 工作表名称为空、过长或重复。');
    }
    names.add(key);
    const width = cells[0]?.length ?? 0;
    if (mergedCells.length || cells.length > counts[i] + 1 || width > maxColumns) throw new Error(invalid);
    for (const [index, row] of cells.entries()) {
      if (!row || row.length !== width) throw new Error(at(name, index + 1) + '列数与表头不符。');
      for (const cell of row) {
        if (!cell || !Object.hasOwn(cell, 'value')) throw new Error(at(name, index + 1) + '单元格不完整。');
      }
    }
    let headers: string[] = [];
    try {
      const values = (cells[0] ?? []).map(cell => cellValue(cell, name, 1));
      if (values.every((v): v is string => typeof v === 'string' && !!excelNameKey(v)) &&
          new Set(values.map(excelNameKey)).size === values.length) headers = values;
    } catch (err) {
      // An unselected notes sheet can have an unusable header. Never ignore
      // structural errors or allow such a sheet to be included in a batch.
      if (!(err instanceof ExcelValueError) || book.length === 1 ||
          (Array.isArray(selection) && selection.includes(name))) throw err;
    }
    return { name, rows: counts[i], headers };
  });
  const rows: ImportPreview['sample'] = [];
  if (selection === undefined && sheets.length > 1) return { sheets, selectedSheets: [], rows };
  const chosen = selection === undefined ? [sheets[0].name] : selection;
  if (!Array.isArray(chosen) || !chosen.length || chosen.length > sheets.length ||
      Object.keys(chosen).length !== chosen.length || new Set(chosen).size !== chosen.length ||
      [...chosen].some(name => !sheets.some(s => s.name === name))) throw new Error('请选择有效且不重复的工作表。');
  const selected = sheets.filter(s => chosen.includes(s.name));
  const headers = selected[0].headers;
  for (const sheet of selected) {
    if (!sheet.headers.length) throw new Error(at(sheet.name, 1) + '表头不能为空或重复，最多支持 128 列。');
    if (!sheet.rows) throw new Error('工作表「' + sheet.name + '」没有数据行。');
  }
  if (selected.reduce((n, s) => n + s.rows, 0) > maxRows) throw new Error('所选工作表合计最多支持 10,000 条数据。');
  const order = excelColumnOrder(selected, columnLinks);
  for (const [index, sheet] of selected.entries()) {
    const { cells } = book[sheets.indexOf(sheet)];
    for (let row = 2; row <= sheet.rows + 1; row++) {
      const values = Object.fromEntries(headers.map((name, j) =>
        [name, cellValue(cells[row - 1]?.[order[index][j]], sheet.name, row)]));
      rows.push({ position: rows.length + 2, source: { sheet: sheet.name, row }, values });
    }
  }
  return { sheets, selectedSheets: selected.map(sheet => sheet.name), rows };
}
