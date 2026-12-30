import { createHash } from 'node:crypto';
import { setImmediate as yieldToEvents } from 'node:timers/promises';
import type { ColumnMeta } from '@host/src/shared/types/database';
import type {
  CsvReviewFilter, CsvReviewPage, ImportDifference, ImportMapping, ImportMatch, ImportSelection, ImportTarget,
} from '@host/src/shared/types/workspace';
import { checkMapping, checkUpdateFields } from '../../shared/utils/importMapping';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { exactScalar, keyOf, type BusinessScope } from './businessImport';
import { ComparisonSpool } from './comparisonSpool';
import { csvReviewWorkbook } from './csvReviewWorkbook';
import { CsvInputError } from './csvStream';
import { CsvFailure } from './csvSource';
import { type CsvReviewFile, scanReviewFiles } from './csvReviewFiles';
import { compareImport, readImportKey } from './importReview';
import type { IoJob } from '@host/src/main/io/jobs';
import { WorkbookError } from './textWorkbook';

type Options = {
  files: CsvReviewFile[]; total: number;
  req: ImportTarget; registry: ConnectionRegistry; columns: ColumnMeta[];
  sources: string[]; mapping: ImportMapping[]; match: ImportMatch;
  keys: string[]; primary: string[]; job: IoJob; check: () => void;
};
type Values = Record<string, unknown>;
type Entry = { row: ImportDifference; identity?: Values };
const pageSize = 50;
const mib = 1024 * 1024;
const changed = 'CSV 文件已变化，请重新预览。';
const expired = 'CSV 核对结果已失效，请重新核对。';
const invalidPrimary = '无法确认完整目标主键，请重新核对。';
const fingerprint = (value: string) => createHash('sha256').update(value).digest('base64');

export class CsvReviewError extends Error {}

function ensure(ok: unknown, message = expired): asserts ok {
  if (!ok) throw new CsvReviewError(message);
}

export class CsvReviewStore {
  private readonly counts: CsvReviewPage['counts'] = {
    changed: 0, unchanged: 0, unmatched: 0, duplicate: 0, missing: 0, conflict: 0, invalid: 0,
  };
  private readonly states: ImportDifference['status'][] = [];
  private readonly positions: number[] = [];
  private writeRestriction?: string;
  private closed = false;

  private constructor(private spool: ComparisonSpool<Entry>, private match: ImportMatch,
    private primary: string[], private keys: string[], private grouped:boolean) {}

  private primaryOf(identity?: Values) {
    ensure(identity && Object.keys(identity).length === this.primary.length && this.primary.every(k =>
      Object.hasOwn(identity, k) && exactScalar(identity[k]) && String(identity[k]).trim()), invalidPrimary);
    return fingerprint(keyOf(identity, this.primary));
  }

  static async create(options: Options): Promise<CsvReviewStore> {
    const { files, total, req, registry, columns, sources, mapping, match, keys, primary, job } = options;
    const check = () => { job.signal.throwIfAborted(); options.check(); };
    let store: CsvReviewStore | undefined;
    try {
      check();
      ensure(Number.isSafeInteger(total) && total > 0 && total <= 100000, 'CSV 核对需要 1 至 100,000 条记录。');
      checkMapping(mapping, sources, columns);
      const pk = columns.filter(c => c.primaryKey).map(c => c.name);
      ensure(primary.length > 0 && primary.length === pk.length && new Set(primary).size === pk.length &&
        primary.every(k => pk.includes(k)), invalidPrimary);
      ensure(keys.length > 0 && new Set(keys).size === keys.length &&
        (match.kind === 'primary' ? Object.keys(match).length === 1 && keys.length === primary.length &&
          keys.every(k => primary.includes(k)) : match.kind === 'unique' && Object.keys(match).length === 2 &&
          typeof match.index === 'string' && match.index.trim()), invalidPrimary);
      checkUpdateFields(mapping, columns, keys);
      const keyMappings = mapping.filter(m => m.target !== null && keys.includes(m.target));

      // Fixed-size hashes bound the index even for large compound keys. A collision
      // can only disqualify both records, never authorize an extra update.
      const seen = new Map<string, boolean>();
      let scanned = 0;
      await scanReviewFiles(files,sources,total,job.signal,async batch => {
        ensure(scanned + batch.length <= total, changed);
        for (const entry of batch) {
          const row = readImportKey(entry, keys, keyMappings);
          if (row.status !== 'unmatched') continue;
          const id = fingerprint(keyOf(row.matchValues, keys));
          seen.set(id, seen.has(id));
        }
        scanned += batch.length;
        job.progress('preview', scanned, total * 2);
      }, check);

      const actualKeys = new Set<string>();
      const mode = structuredClone(match);
      const review = new CsvReviewStore(await ComparisonSpool.create<Entry>(256 * mib), mode, [...primary], [...keys],files.length>1);
      store = review;
      await scanReviewFiles(files,sources,total,job.signal,async batch => {
        ensure(review.states.length + batch.length <= total, changed);
        const scope: BusinessScope = { keys, primary, identities: new Map(), signal: job.signal };
        const result = await compareImport(req, registry, columns, batch, sources, mapping, match, check, scope, key => {
          const repeated = seen.get(fingerprint(key));
          ensure(repeated !== undefined, changed);
          return repeated;
        });
        check();
        review.writeRestriction ??= result.writeRestriction;
        for (const row of result.rows) {
          const identity = scope.identities.get(row.position);
          if (identity || row.status === 'changed' || row.status === 'unchanged') {
            const id = review.primaryOf(identity);
            ensure(!actualKeys.has(id), '多行匹配到同一目标主键，请重新核对。');
            actualKeys.add(id);
          }
          const entry = { row, identity: row.status === 'changed' ? identity : undefined };
          ensure(Buffer.byteLength(JSON.stringify(entry)) <= 512 * 1024,
            'CSV 第 ' + row.position + ' 行核对结果超过 512 KiB，请缩小字段范围。');
          await review.spool.append(0, entry);
          review.states.push(row.status);
          review.positions.push(row.position);
          review.counts[row.status]++;
        }
        job.progress('preview', total + review.states.length, total * 2);
      }, check);
      ensure(review.states.length === total, changed);
      await review.spool.flush();
      check();
      return review;
    } catch (error) {
      await store?.close();
      job.signal.throwIfAborted();
      if (error instanceof CsvReviewError) throw error;
      if (error instanceof CsvInputError || error instanceof CsvFailure) throw new CsvReviewError(error.message);
      throw new CsvReviewError('CSV 核对未完成，请检查字段映射、匹配键、读取权限和临时磁盘空间。');
    }
  }

  private async *blocks(skip: number, take: number, mask?: Uint8Array) {
    // A window can close the lease while a read is pending. Do not expose
    // filesystem paths or encryption errors, or return a partially read page.
    try { yield* this.spool.blocks(0, skip, take, mask); }
    catch { throw new CsvReviewError(expired); }
  }

  private range(filter: CsvReviewFilter) {
    ensure(!this.closed);
    ensure(typeof filter === 'string' && (filter === 'all' || Object.hasOwn(this.counts, filter)), 'CSV 筛选条件无效。');
    const matched = filter === 'all' ? this.states.length : this.counts[filter];
    const mask = filter === 'all' ? undefined : Uint8Array.from(this.states, status => Number(status === filter));
    return { matched, mask };
  }

  async page(token: string, page: number, filter: CsvReviewFilter, check: () => void): Promise<CsvReviewPage> {
    check();
    const { matched, mask } = this.range(filter);
    ensure(Number.isSafeInteger(page) && page >= 1 && page <= Math.max(1, Math.ceil(matched / pageSize)), 'CSV 页码无效。');
    const skip = (page - 1) * pageSize;
    const take = Math.min(pageSize, matched - skip);
    const rows: ImportDifference[] = [];
    for await (const entries of this.blocks(skip, take, mask)) {
      check();
      for (const { row } of entries) rows.push(row);
    }
    check();
    ensure(!this.closed && rows.length === take);
    return { token, page, pageSize, filter, total: this.states.length, counts: { ...this.counts }, rows,
      match: structuredClone(this.match), writeRestriction: this.writeRestriction };
  }

  async selected(selection: ImportSelection[], check: () => void) {
    check();
    ensure(!this.closed);
    ensure(!this.writeRestriction, this.writeRestriction);
    const invalid = '请仅勾选已核对且存在差异的行和字段。';
    ensure(Array.isArray(selection) && selection.length > 0, invalid);
    ensure(selection.length <= 500, '一次最多勾选 500 行，请分批更新。');
    ensure(Object.keys(selection).length === selection.length, invalid);
    const wanted = new Map<number, Set<string>>();
    for (const item of selection) {
      ensure(item && typeof item === 'object' && !Array.isArray(item) && Object.keys(item).length === 2 &&
        Object.hasOwn(item, 'position') && Object.hasOwn(item, 'fields') &&
        Number.isSafeInteger(item.position) && !wanted.has(item.position) && Array.isArray(item.fields) &&
        item.fields.length > 0 && item.fields.length <= 256 && Object.keys(item.fields).length === item.fields.length, invalid);
      const fields = new Set(item.fields);
      ensure(fields.size === item.fields.length && [...fields].every(f => typeof f === 'string'), invalid);
      wanted.set(item.position, fields);
    }
    const mask = Uint8Array.from(this.positions, position => Number(wanted.has(position)));
    const chosen = new Map<number, ImportDifference>();
    const identities = new Map<number, Values>();
    let bytes = 0;
    for await (const entries of this.blocks(0, wanted.size, mask)) {
      check();
      for (const { row, identity } of entries) {
        const fields = wanted.get(row.position);
        ensure(fields && row.status === 'changed' && identity && !chosen.has(row.position), invalid);
        this.primaryOf(identity);
        const cells = row.cells.filter(cell => fields.has(cell.field));
        ensure(cells.length === fields.size, invalid);
        const selected = { ...row, cells };
        bytes += Buffer.byteLength(JSON.stringify([selected, identity]));
        ensure(bytes <= 8 * mib, '勾选内容超过 8 MiB，请分批更新。');
        chosen.set(row.position, selected);
        identities.set(row.position, identity);
      }
    }
    check();
    ensure(!this.closed && chosen.size === wanted.size, invalid);
    return { rows: [...wanted.keys()].map(position => chosen.get(position)!), identities };
  }

  async workbook(filter: CsvReviewFilter, selection: ImportSelection[], check: () => void,
      progress: (done: number, total: number) => void): Promise<{ bytes: Uint8Array; total: number }> {
    const active = () => { check(); ensure(!this.closed); };
    active();
    const { matched, mask } = this.range(filter);
    ensure(matched, '当前筛选条件下没有可导出的核对记录。');
    ensure(Array.isArray(selection) && Object.keys(selection).length === selection.length, '请核对勾选范围。');
    // Validate against the complete result, including changes on other pages.
    // Only positions and field names are needed to annotate the public rows.
    const selected = new Map<number, Set<string>>();
    if (selection.length) {
      const { rows } = await this.selected(selection, active);
      for (const row of rows) selected.set(row.position, new Set(row.cells.map(cell => cell.field)));
    }
    active();
    let done = 0;
    progress(0, matched);
    active();
    try {
      const book = csvReviewWorkbook({ keys: this.keys, match: this.match, counts: this.counts, filter, grouped:this.grouped }, selected);
      for await (const entries of this.blocks(0, matched, mask)) {
        active();
        for (const { row } of entries) {
          book.add(row);
          done++;
          if (done % 64 === 0 && done < matched) {
            progress(done, matched);
            await yieldToEvents();
            active();
          }
        }
      }
      await yieldToEvents();
      active();
      const bytes = book.finish();
      await yieldToEvents();
      active();
      progress(done, matched);
      active();
      return { bytes, total: done };
    } catch (error) {
      if (error instanceof WorkbookError) throw new CsvReviewError(error.message);
      throw error;
    }
  }

  async close() {
    if (this.closed) return;
    this.closed = true;
    try { await this.spool.close(); }
    catch { throw new CsvReviewError('未能清理 CSV 核对缓存。'); }
  }
}
