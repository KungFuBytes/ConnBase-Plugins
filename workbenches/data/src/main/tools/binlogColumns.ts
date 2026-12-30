import type { RowColumn, RowImage } from '@host/src/shared/types/localBinlog';

export class BinlogError extends Error {}
export function check(valid: unknown, reason = '事件字段无效或已截断'): asserts valid {
  if (!valid) throw new BinlogError(reason);
}

/** A cursor is always scoped to one length-delimited event, metadata block or value. */
export class Cursor {
  private pos = 0;
  constructor(private readonly data: Buffer) {}
  get left() { return this.data.length - this.pos; }
  take(size: number) {
    check(size >= 0 && size <= this.left);
    this.pos += size;
    return this.data.subarray(this.pos - size, this.pos);
  }
  uint(size = 1) { return this.take(size).readUIntLE(0, size); }
  length() {
    const prefix = this.uint();
    if (prefix < 251) return prefix;
    check(prefix === 252 || prefix === 253, '字段长度超出预览范围');
    return this.uint(prefix - 250);
  }
  identifier(length: number) {
    check(length > 0 && length <= 256);
    const value = utf8(this.take(length));
    check(!value.includes('\0'));
    return value;
  }
}

const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
function utf8(data: Buffer) {
  try { return decoder.decode(data); }
  catch { throw new BinlogError('字段包含无效的 UTF-8 数据'); }
}
const hex = (value: Buffer) => '0x' + value.toString('hex');
const bit = (mask: Buffer, index: number) => Boolean(mask[index >> 3] & (1 << (index % 8)));
const pad = (n: number, places = 2) => String(n).padStart(places, '0');

interface Column extends RowColumn {
  code: number;
  width: number;
  scale: number;
  nullable: boolean;
  unsigned?: boolean;
  charset?: number;
}
const names: Record<number, string> = {
  1:'TINYINT', 2:'SMALLINT', 3:'INT', 4:'FLOAT', 5:'DOUBLE', 8:'BIGINT', 9:'MEDIUMINT',
  10:'DATE', 13:'YEAR', 15:'VARCHAR', 16:'BIT', 17:'TIMESTAMP', 18:'DATETIME', 19:'TIME',
  245:'JSON', 246:'DECIMAL', 247:'ENUM', 248:'SET', 252:'BLOB/TEXT', 254:'CHAR', 255:'GEOMETRY',
};
const integers: Record<number, number> = { 1:1, 2:2, 3:4, 8:8, 9:3 };
const numeric = (c: Column) => [1,2,3,4,5,8,9,13,246].includes(c.code);
const character = (c: Column) => [15,252,254].includes(c.code);
const utf8Collation = (id = 0) => [33,45,46,83].includes(id) || id >= 192 && id <= 215
  || id >= 224 && id <= 247 || id >= 255 && id <= 323;

function column(code: number, meta: Cursor, nullable: boolean): Column {
  let width = 0, scale = 0;
  switch (code) {
    case 4: case 5:
      width = meta.uint();
      check(width === (code === 4 ? 4 : 8));
      break;
    case 15: width = meta.uint(2); break;
    case 16: {
      const extra = meta.uint();
      width = meta.uint() * 8 + extra;
      check(extra <= 7 && width > 0 && width <= 64);
      break;
    }
    case 17: case 18: case 19: scale = meta.uint(); check(scale <= 6); break;
    case 245: case 252: case 255: width = meta.uint(); check(width >= 1 && width <= 4); break;
    case 246:
      width = meta.uint(); scale = meta.uint();
      check(width > 0 && width <= 65 && scale <= width && scale <= 30);
      break;
    case 254: { // MYSQL_TYPE_STRING also encodes ENUM, SET and long CHAR fields.
      const high = meta.uint();
      code = high | 0x30;
      width = meta.uint() | (((high & 0x30) ^ 0x30) << 4);
      check(code === 254 || code === 247 && width >= 1 && width <= 2 || code === 248 && width >= 1 && width <= 8);
      break;
    }
    default: check(integers[code] || code === 10 || code === 13, '不支持列类型 ' + code);
  }
  return { code, width, scale, nullable, type: names[code] };
}

/** TABLE_MAP optional metadata uses MSB-first sign bits and character-column indexes. */
function attributes(input: Cursor, columns: Column[]) {
  const seen = new Set<number>();
  while (input.left) {
    const key = input.uint();
    const field = new Cursor(input.take(input.length()));
    check(!seen.has(key), '表映射包含重复属性');
    seen.add(key);
    switch (key) {
      case 1: {
        const numbers = columns.filter(numeric);
        const signs = field.take(Math.ceil(numbers.length / 8));
        numbers.forEach((c, i) => { c.unsigned = bit(signs, (i & ~7) + 7 - (i % 8)); });
        break;
      }
      case 2: case 3: {
        check(!seen.has(key === 2 ? 3 : 2));
        const strings = columns.filter(character);
        if (key === 3) {
          for (const c of strings) c.charset = field.length();
        } else {
          const id = field.length();
          for (const c of strings) c.charset = id;
          while (field.left) {
            const c = strings[field.length()];
            check(c);
            c.charset = field.length();
          }
        }
        break;
      }
      case 4:
        for (const c of columns) c.name = field.identifier(field.length());
        break;
      case 8: case 9:
        while (field.left) {
          const c = columns[field.length()];
          check(c && !c.primary);
          c.primary = true;
          if (key === 9) field.length(); // prefix width
        }
        break;
      default: continue; // Length-delimited attributes that do not affect row layout.
    }
    check(!field.left);
  }
}

export function readTable(input: Cursor) {
  const id = input.uint(6);
  input.take(2);
  const database = input.identifier(input.uint());
  check(input.uint() === 0);
  const table = input.identifier(input.uint());
  check(input.uint() === 0);
  const count = input.length();
  check(count >= 1 && count <= 1024, '列数超出预览范围');
  const types = input.take(count);
  const meta = new Cursor(input.take(input.length()));
  const nullable = input.take(Math.ceil(count / 8));
  const columns = Array.from(types, (code, index) => column(code, meta, bit(nullable, index)));
  check(!meta.left, '表映射列元数据长度不匹配');
  attributes(input, columns);
  const labels: RowColumn[] = columns.map(({ type, code, unsigned, name, primary, charset }) => {
    if (integers[code] && unsigned) type += ' UNSIGNED';
    if (integers[code] && unsigned === undefined) type += '（符号未知）';
    if (charset !== undefined && !utf8Collation(charset)) type += '（字节）';
    return { type, name, primary };
  });
  return { id, database, table, columns, labels };
}

// DECIMAL packs nine decimal digits into four big-endian bytes, with a biased sign bit.
function decimal(input: Cursor, precision: number, scale: number) {
  const widths = [0,1,1,2,2,3,3,4,4,4];
  const size = (digits: number) => Math.floor(digits / 9) * 4 + widths[digits % 9];
  const raw = Buffer.from(input.take(size(precision - scale) + size(scale)));
  const negative = !(raw[0] & 128);
  raw[0] ^= 128;
  if (negative) for (let i = 0; i < raw.length; i++) raw[i] ^= 255;
  let offset = 0;
  function group(digits: number) {
    const n = raw.readUIntBE(offset, widths[digits]);
    check(n < 10 ** digits);
    offset += widths[digits];
    return pad(n, digits);
  }
  let integer = '', fraction = '';
  for (let n = precision - scale; n > 0;) {
    const digits = n % 9 || 9;
    integer += group(digits);
    n -= digits;
  }
  for (let n = scale; n > 0; n -= 9) fraction += group(Math.min(n, 9));
  return (negative ? '-' : '') + (integer.replace(/^0+/, '') || '0') + (scale ? '.' + fraction : '');
}

function temporal(input: Cursor, code: number, scale: number) {
  const size = code === 17 ? 4 : code === 18 ? 5 : 3;
  let packed = input.take(size).readUIntBE(0, size);
  const bytes = Math.ceil(scale / 2);
  let fraction = bytes ? input.take(bytes).readUIntBE(0, bytes) : 0;
  const negative = code === 19 && packed < 0x800000;
  if (code === 19) {
    packed -= 0x800000;
    if (negative && fraction) {
      packed++;
      fraction = 2 ** (bytes * 8) - fraction;
    }
    packed = Math.abs(packed);
  }
  check(fraction < 10 ** (bytes * 2) && (!(scale % 2) || !(fraction % 10)));
  const suffix = scale ? '.' + pad(fraction, bytes * 2).slice(0, scale) : '';
  if (code === 17) return (packed ? new Date(packed * 1000).toISOString().slice(0, 19).replace('T', ' ')
    : '0000-00-00 00:00:00') + suffix + ' UTC';
  let prefix = negative ? '-' : '';
  if (code === 18) {
    packed -= 0x8000000000;
    check(packed >= 0);
    const days = Math.floor(packed / 2 ** 17);
    const ym = days >> 5;
    check(ym < 130000);
    prefix = pad(Math.floor(ym / 13), 4) + '-' + pad(ym % 13) + '-' + pad(days & 31) + ' ';
    packed &= 0x1ffff;
  }
  const h = packed >> 12, m = packed >> 6 & 63, s = packed & 63;
  check(h <= (code === 19 ? 838 : 23) && m < 60 && s < 60);
  return prefix + pad(h) + ':' + pad(m) + ':' + pad(s) + suffix;
}

function value(input: Cursor, {code, width, scale, unsigned, charset}: Column) {
  const size = integers[code];
  if (size) {
    const bytes = input.take(size);
    const u = size === 8 ? bytes.readBigUInt64LE() : bytes.readUIntLE(0, size);
    const s = size === 8 ? bytes.readBigInt64LE() : bytes.readIntLE(0, size);
    if (unsigned === undefined && u !== s) return s + ' / ' + u;
    return String(unsigned ? u : s);
  }
  switch (code) {
    case 4: case 5: {
      const n = code === 4 ? input.take(4).readFloatLE() : input.take(8).readDoubleLE();
      check(Number.isFinite(n));
      return String(n);
    }
    case 10: {
      const packed = input.uint(3);
      check((packed >> 9) < 10000 && (packed >> 5 & 15) <= 12);
      return pad(packed >> 9, 4) + '-' + pad(packed >> 5 & 15) + '-' + pad(packed & 31);
    }
    case 13: { const year = input.uint(); return year ? String(year + 1900) : '0000'; }
    case 16: return hex(input.take(Math.ceil(width / 8)));
    case 17: case 18: case 19: return temporal(input, code, scale);
    case 246: return decimal(input, width, scale);
    case 247: return String(input.uint(width));
    case 248: return hex(input.take(width));
    case 15: case 254: case 245: case 252: case 255: {
      const packed = code === 15 || code === 254;
      const length = input.uint(packed ? (width > 255 ? 2 : 1) : width);
      check(!packed || length <= width);
      check(length <= 64 * 1024, '单个值超过 64 KiB 预览上限');
      const data = input.take(length);
      return utf8Collation(charset) ? JSON.stringify(utf8(data)) : hex(data);
    }
    default: throw new BinlogError('不支持列类型 ' + code);
  }
}

export function readImage(input: Cursor, columns: Column[], included: Buffer): RowImage {
  const count = columns.reduce((sum, _, index) => sum + Number(bit(included, index)), 0);
  check(count > 0, '行事件没有可读取的列');
  const nulls = input.take(Math.ceil(count / 8));
  let index = 0;
  return columns.map((c, i) => {
    if (!bit(included, i)) return undefined;
    if (!bit(nulls, index++)) return value(input, c);
    check(c.nullable, '非空列出现 NULL 标志');
    return null;
  });
}
