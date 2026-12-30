import type { WebContents } from 'electron';
import {
  comparisonIdleMs, comparisonPageSize, differenceTypes,
  type ComparedRow, type DifferenceFilter, type DifferenceType, type LargeComparisonRequest, type LargeComparisonResult,
} from '@host/src/shared/types/rowComparison';
import { ComparisonError, comparisonRange } from '@host/src/shared/utils/comparisonRows';
import { readSqlitePage } from '@host/src/main/io/sqliteComparison';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { publishFile } from './importExport';
import type { IoJob } from '@host/src/main/io/jobs';
import { compareLargeTables, listComparisonFields, listComparisonKeys, listComparisonMapping,
  type ApproveKeyExchange, type ComparisonData } from './largeComparison';
import { rightField } from './comparisonMapping';
import { SelectedSync, type ApproveSelection } from './selectedSync';
import { SelectedDelete } from './selectedDelete';
import { comparisonWorkbook } from './comparisonWorkbook';

type Group = { index: number; count: number; hits?: Uint8Array };
type Selection = DifferenceFilter & { groups: Group[]; matched: number };
type ViewRequest = Extract<LargeComparisonRequest, { action: 'page' | 'export' }>;
type SaveReport = (format:'json'|'xlsx') => Promise<string | undefined>;
const expired = '结果已过期、连接已变化或窗口已关闭，请重新对比。';

class Report {
  private readonly sync:SelectedSync;
  private readonly deletion:SelectedDelete;
  private cached?: Selection;
  private timer: NodeJS.Timeout;
  private active = true;
  private lastAccess = Date.now();

  constructor(readonly data: ComparisonData, private owner: WebContents, private remove: () => void,
      registry:ConnectionRegistry,approve?:ApproveSelection,exchange?:ApproveKeyExchange) {
    this.sync=new SelectedSync(data,registry,approve);
    this.deletion=new SelectedDelete(data,registry,approve,exchange);
    owner.once('destroyed', this.dispose);
    owner.once('did-navigate', this.dispose);
    owner.once('render-process-gone', this.dispose);
    this.timer = setInterval(() => {
      try {
        data.check();
        if (Date.now() - this.lastAccess > comparisonIdleMs) this.dispose();
      } catch { this.dispose(); }
    }, 30_000);
    this.timer.unref();
  }

  dispose = () => {
    this.remove();
    this.active = false;
    clearInterval(this.timer);
    this.owner.removeListener('destroyed', this.dispose);
    this.owner.removeListener('did-navigate', this.dispose);
    this.owner.removeListener('render-process-gone', this.dispose);
    this.cached = undefined;
    // On window shutdown there is no caller left to receive a file removal error.
    return this.data.spool.close().catch(() => {});
  };

  private check(job: IoJob) {
    job.signal.throwIfAborted();
    if (!this.active || Date.now()-this.lastAccess>comparisonIdleMs) throw new ComparisonError(expired);
    this.data.check();
    this.lastAccess = Date.now();
  }

  // Keep one byte per candidate for the last query, never a second copy of the rows.
  private visible(row: ComparedRow): ComparedRow {
    const { keys, fields, ignored } = this.data.summary;
    const {rightNames}=this.data;
    if (!this.data.identities && !ignored.length && !rightNames) return row;
    const names = [...keys,...fields];
    const project = (r: ComparedRow['left'],right:boolean) => r &&
      Object.fromEntries(names.map(k=>[k,r[right?rightField(rightNames,k):k]]));
    return { ...row, left:project(row.left,false), right:project(row.right,true) };
  }

  private async select({ filter, query }: DifferenceFilter, job: IoJob): Promise<Selection> {
    if ((filter !== 'differences' && !differenceTypes.includes(filter)) ||
        typeof query !== 'string' || query.length > 200) throw new ComparisonError('请检查差异类型和搜索条件。');
    query = query.trim().toLowerCase();
    if (this.cached?.filter === filter && this.cached.query === query) return this.cached;
    const { summary, spool } = this.data;
    const types: readonly DifferenceType[] = filter === 'differences' ? differenceTypes : [filter];
    const total = types.reduce((sum, status) => sum + summary.counts[status], 0);
    const groups: Group[] = [];
    let scanned = 0;
    for (const status of types) {
      const index = differenceTypes.indexOf(status);
      if (!query) {
        groups.push({ index, count: summary.counts[status] });
        continue;
      }
      const hits = new Uint8Array(summary.counts[status]);
      let count = 0;
      let at = 0;
      for await (const rows of spool.blocks(index)) {
        this.check(job);
        for (const raw of rows) {
          const row = this.visible(raw);
          const text = JSON.stringify([row.key, row.different, row.left, row.right]);
          if (text.toLowerCase().includes(query)) { hits[at] = 1; count++; }
          at++;
        }
        scanned += rows.length;
        if (scanned % 1024 < rows.length || scanned === total) job.progress('preview', scanned, total, 3);
      }
      if (at !== hits.length) throw new ComparisonError(expired);
      groups.push({ index, count, hits });
    }
    this.check(job);
    return this.cached = { filter, query, groups, matched: groups.reduce((n, group) => n + group.count, 0) };
  }

  private async *read(s: Selection, job: IoJob, skip = 0, take = s.matched) {
    for (const group of s.groups) {
      if (!take) return;
      if (skip >= group.count) { skip -= group.count; continue; }
      for await (const rows of this.data.spool.blocks(group.index, skip, take, group.hits)) {
        this.check(job);
        take -= rows.length;
        yield rows.map(row => this.visible(row));
      }
      skip = 0;
    }
    this.check(job);
    if (take) throw new ComparisonError(expired);
  }

  async synchronize(req: Extract<LargeComparisonRequest,{action:'syncPreview'|'syncApply'|'deletePreview'|'deleteApply'}>,job:IoJob) {
    if (req.action==='deletePreview' || req.action==='deleteApply') {
      this.sync.invalidate();
      try { return await this.deletion.run(req,job,()=>this.check(job)); }
      finally { if (req.action==='deleteApply') await this.dispose(); }
    }
    this.deletion.invalidate();
    try { return await this.sync.run(req,job,()=>this.check(job)); }
    finally { if (req.action==='syncApply') await this.dispose(); }
  }

  async view(req: ViewRequest, job: IoJob, choosePath: SaveReport): Promise<LargeComparisonResult> {
    this.check(job);
    if (req.action === 'export' && (req.format !== 'json' && req.format !== 'xlsx' ||
        Object.keys(req).some(k=>!['requestId','action','format','filter','token','query'].includes(k)))) {
      throw new ComparisonError('导出格式无效，请选择 JSON 或 Excel。');
    }
    const selection = await this.select(req, job);
    const { matched } = selection;
    if (req.action === 'page') {
      const page = req.page;
      const start = (page - 1) * comparisonPageSize;
      if (!Number.isSafeInteger(page) || page < 1 || (page !== 1 && start >= matched)) {
        throw new ComparisonError('页码超出范围。');
      }
      const rows: ComparedRow[] = [];
      for await (const batch of this.read(selection, job, start, Math.min(matched - start, comparisonPageSize))) {
        rows.push(...batch);
      }
      this.check(job);
      return { kind: 'page', matched, page, rows, rowIds:rows.map(r=>this.sync.id(r)),
        ...(this.data.deleteIdentity && this.data.summary.deletion?{deleteIds:rows.map(r=>this.deletion.id(r))}:{}) };
    }

    if (!matched) throw new ComparisonError('没有符合条件的差异。');
    const { format } = req;
    const path = await choosePath(format);
    if (!path) return { kind: 'canceled' };
    if (!path.toLowerCase().endsWith('.' + format)) {
      throw new ComparisonError(format === 'json' ? '请选择 JSON 文件。' : '请选择 Excel (.xlsx) 文件。');
    }
    this.check(job);
    const { left, right, summary } = this.data;
    const { fields, keys, excluded, counts, leftRows, rightRows } = summary;
    const m=summary.mapping;
    const mapping=m.kind==='names' ? {kind:'names'} : {
      kind:m.kind,key:m.key,pairs:m.pairs,...(m.kind==='partial'?{omitted:m.omitted}:{}),
    };
    const match = summary.match.kind==='unique' ? {kind:'unique',fields:summary.match.fields,
      leftIndex:summary.match.leftIndex,rightIndex:summary.match.rightIndex} : {kind:'primary'};
    const scope = { left, right, fields, keys, match, mapping, ignored:summary.ignored, excluded, leftRows, rightRows, counts,
      consistentSnapshot: false, range: comparisonRange, filter: req.filter, searched: !!selection.query, matched };
    let written = 0;
    await publishFile(path, async file => {
      const book = format === 'xlsx' ? comparisonWorkbook(summary, left, right, req, matched) : undefined;
      if (!book) await file.writeFile('{"scope":' + JSON.stringify(scope) + ',"differences":[\n');
      for await (const batch of this.read(selection, job)) {
        if (book) {
          for (const row of batch) book.add(row);
        } else {
          await file.writeFile((written ? ',\n' : '') + batch.map(row => JSON.stringify(row)).join(',\n'));
        }
        written += batch.length;
        if (written % 1024 < batch.length || written === matched) job.progress('export', written, matched);
      }
      if (written !== matched) throw new ComparisonError(expired);
      this.check(job);
      await file.writeFile(book ? book.finish() : '\n]}\n');
      this.check(job);
    }, job.signal);
    return { kind: 'export', format, rows: written };
  }
}

export class LargeComparisons {
  private reports = new Map<WebContents, Report>();
  private busy = new Set<WebContents>();

  constructor(private registry: ConnectionRegistry, private choosePath: SaveReport,
    private approve?:ApproveSelection, private approveExchange?: ApproveKeyExchange) {}

  async run(owner: WebContents, req: LargeComparisonRequest, job: IoJob, guard: () => void): Promise<LargeComparisonResult> {
    if (this.busy.has(owner)) throw new ComparisonError('当前窗口已有对比任务，请先停止。');
    this.busy.add(owner);
    try {
      guard();
      req = structuredClone(req);
      if (req.action === 'sqlitePage') {
        return { kind: 'sqlitePage', rows: await readSqlitePage(this.registry, req, job, guard) };
      }
      const report = this.reports.get(owner);
      if (req.action === 'compare' || req.action === 'keys' || req.action === 'fields' || req.action === 'mapping') {
        const allowed = ['action', 'requestId', 'left', 'right'];
        if (req.action !== 'mapping') allowed.push('mapping');
        if (req.action === 'compare' || req.action === 'fields') allowed.push('match');
        if (req.action === 'compare') allowed.push('ignored');
        if (Object.keys(req).some(k => !allowed.includes(k))) {
          throw new ComparisonError('全表对比请求无效。');
        }
        if (req.action === 'mapping') {
          return await listComparisonMapping(this.registry,req.left,req.right,job,guard);
        }
        if (!req.mapping) throw new ComparisonError('必须明确选择字段映射方式。');
        if (req.action === 'fields') {
          const fields = await listComparisonFields(this.registry, req.left, req.right, req.mapping, req.match, job, guard);
          return { kind:'fields', fields };
        }
        await report?.dispose();
        if (req.action === 'keys') {
          return { kind:'keys', ...await listComparisonKeys(this.registry, req.left, req.right, req.mapping, job, guard) };
        }
        const data = await compareLargeTables(this.registry, req.left, req.right, req.mapping, req.match, req.ignored,
          job, guard, this.approveExchange);
        this.reports.set(owner, new Report(data, owner, () => this.reports.delete(owner),this.registry,this.approve,this.approveExchange));
        return structuredClone(data.summary);
      }
      if (!report || report.data.summary.token !== req.token) throw new ComparisonError(expired);
      if (req.action === 'release') {
        await report.dispose();
        return { kind: 'released' };
      }
      if (req.action==='syncPreview' || req.action==='syncApply' || req.action==='deletePreview' || req.action==='deleteApply') {
        return await report.synchronize(req,job);
      }
      if (req.action !== 'page' && req.action !== 'export') throw new ComparisonError('无效操作。');
      return await report.view(req, job, this.choosePath);
    } finally { this.busy.delete(owner); }
  }
}
