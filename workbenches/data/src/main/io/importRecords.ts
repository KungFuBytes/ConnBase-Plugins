import Papa from 'papaparse';
import type { ImportFormat, ImportPreview } from '@host/src/shared/types/workspace';

type ImportRows = ImportPreview['sample'];

function rejectBatch(total: number, failures: string[]) {
  if (failures.length) {
    const more = failures.length > 10 ? '（只列出前 10 条）' : '';
    throw new Error(`共 ${total} 条，${failures.length} 条异常，整批未写入${more}。${failures.slice(0, 10).join('；')}`);
  }
}

function parseCsv(content: string): ImportRows {
  const rows: ImportRows = [];
  const failures: string[] = [];
  let fields: string[] | undefined;
  let offset = 0;
  let position = 1;
  // Read arrays to catch duplicate headers before Papa can rename or overwrite them.
  Papa.parse<string[]>(content, {
    delimiter: ',',
    dynamicTyping: false,
    step({ data, errors, meta }) {
      if (offset === content.length) return; // trailing record separator
      const raw = content.slice(offset, meta.cursor);
      offset = meta.cursor;
      const line = position;
      position += raw.match(/\r\n?|\n/g)?.length ?? 0;
      const record = raw.replace(/(?:\r\n?|\n)$/, '');
      // Papa accepts stray quotes in unquoted fields. Reject those as malformed CSV.
      const valid = !errors.length && /^(?:"(?:[^"]|"")*"|[^",\r\n]*)(?:,(?:"(?:[^"]|"")*"|[^",\r\n]*))*$/.test(record);
      if (!fields) {
        if (!valid) throw new Error('CSV 第 1 行表头格式错误。');
        if (data.some(name => !name.trim())) throw new Error('CSV 第 1 行包含空列名。');
        if (new Set(data).size !== data.length) throw new Error('CSV 第 1 行包含重复列名。');
        fields = data;
      } else if (!valid) {
        failures.push(`第 ${line} 行引号或换行格式错误`);
      } else if (data.length !== fields.length) {
        failures.push(`第 ${line} 行应有 ${fields.length} 列，实际 ${data.length} 列`);
      } else {
        const values = Object.fromEntries(fields.map((field, i) => [field, data[i]]));
        rows.push({ position: line, values });
      }
    },
  });
  rejectBatch(rows.length + failures.length, failures);
  return rows;
}

// Compare significant digits and the decimal point, allowing exponent notation,
// insignificant zeros and harmless changes such as 0.0000001 -> 1e-7.
function decimalToken(value: string) {
  const [number, exponent = '0'] = value.toLowerCase().split('e');
  const [whole, fraction = ''] = number.replace(/^-/, '').split('.');
  const digits = (whole + fraction).replace(/^0+/, '');
  if (!digits) return '0';
  return digits.replace(/0+$/, '') + 'e' + (Number(exponent) + digits.length - fraction.length);
}

function parseJson(content: string): ImportRows {
  // Node's reviver provides the exact numeric token before conversion to a JS double.
  const parsed: unknown = JSON.parse(content, (key, value, context?: { source?: string }) => {
    if (typeof value === 'number') {
      const literal = context?.source;
      if (!Number.isFinite(value) || (Number.isInteger(value) && !Number.isSafeInteger(value)) ||
          (literal && literal !== String(value) && decimalToken(literal) !== decimalToken(String(value)))) {
        throw new Error(`JSON 字段「${key}」可能丢失精度，请用双引号保留原值。`);
      }
    }
    return value;
  });
  const items = Array.isArray(parsed) ? parsed : [parsed];
  const failures: string[] = [];
  const rows: ImportRows = [];
  items.forEach((values, i) => {
    if (!values || typeof values !== 'object' || Array.isArray(values) || !Object.keys(values).length) {
      failures.push(`第 ${i + 1} 项应为非空对象`);
    } else {
      rows.push({ position: i + 1, values });
    }
  });
  rejectBatch(items.length, failures);
  return rows;
}

export function parseImportRows(content: string, format: Extract<ImportFormat, 'csv' | 'json'>): ImportRows {
  const text = content.replace(/^\uFEFF/, '');
  if (format === 'json') return parseJson(text);
  if (format === 'csv') return parseCsv(text);
  throw new Error('不支持的文件格式。');
}

export function parseImportRecords(content: string, format: Extract<ImportFormat, 'csv' | 'json'>) {
  return parseImportRows(content, format).map(row => row.values);
}
