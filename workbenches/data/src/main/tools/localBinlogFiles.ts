import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import type { LocalBinlogPreview } from '@host/src/shared/types/localBinlog';
import { readLocalBinlog } from './localBinlog';
import { check } from './binlogColumns';

/** Constructed only from a complete host scan. No file names, XIDs, server IDs, timestamps, object names or values. */
export function localBinlogSummary(preview: LocalBinlogPreview) {
  const number = (n: number) => {
    check(Number.isSafeInteger(n) && n >= 0, '事务摘要计数无效');
    return n;
  };
  return JSON.stringify({
    unit: 'row-changes', position: 4, endPosition: number(preview.size),
    events: number(preview.events), rowEvents: number(preview.rowEvents), rows: number(preview.totalRows),
    missing: number(preview.missing), unknownStatements: number(preview.otherQueries),
    transactions: preview.transactions.map((tx, i) => ({
      number: i + 1, position: number(tx.start), endPosition: number(tx.end),
      rows: number(tx.rows), rowEvents: number(tx.rowEvents), missing: number(tx.missing),
      counts: { INSERT: number(tx.counts.INSERT), UPDATE: number(tx.counts.UPDATE), DELETE: number(tx.counts.DELETE) },
    })),
  }, null, 2);
}

interface Selection {
  token: string;
  path: string;
  digest: string;
  summary: string;
  owner: object;
}

/** A selected path stays in the main process. Keep only the redacted summary and a content binding between reads. */
export class LocalBinlogFiles {
  private selected?: Selection;
  private job?: { id: string; cancelled: boolean };

  constructor(private owner: () => object | undefined) {}

  cancel(id: string) {
    if (this.job?.id === id) this.job.cancelled = true;
  }

  close(token?: string) {
    if (token !== undefined && this.selected?.token !== token) return;
    this.selected = undefined;
    if (this.job) this.job.cancelled = true;
  }

  private current(token: string) {
    const source = this.selected;
    check(source && source.token === token && source.owner === this.owner(), '文件预览已失效，请重新选择。');
    return source;
  }

  async open(id: string, choose: () => Promise<string | undefined>) {
    return this.read(id, choose, 0);
  }

  async page(id: string, token: string, firstRow: number) {
    const source = this.current(token);
    return this.read(id, async () => source.path, firstRow, source);
  }

  private async read(id: string, choose: () => Promise<string | undefined>, firstRow: number, source?: Selection) {
    check(typeof id === 'string' && /^[a-zA-Z0-9-]{1,64}$/.test(id) && Number.isSafeInteger(firstRow) &&
      firstRow >= 0 && firstRow < 1_000_000, '无效的本地日志请求');
    check(!this.job, '请先完成当前的本地日志预览');
    const owner = this.owner();
    check(owner, '工作空间已锁定');
    const job = this.job = { id, cancelled: false };
    try {
      const path = await choose();
      if (!path || job.cancelled) return null;
      const active = () => {
        check(!job.cancelled && owner === this.owner() && (!source || source === this.selected), '本地日志预览已取消');
      };
      active();
      let digest = '';
      const preview = await readLocalBinlog(path, active, firstRow, value => { digest = value; });
      active();
      check(digest && (!source || source.digest === digest), '日志内容已变更，请重新选择文件。');
      const token = source?.token ?? randomUUID();
      this.selected = { token, owner, path, digest, summary: localBinlogSummary(preview) };
      return { ...preview, token };
    } finally { this.job = undefined; }
  }

  async export(token: string, choose: () => Promise<string | undefined>) {
    const source = this.current(token);
    const file = await choose();
    if (!file) return false;
    check(source === this.current(token), '文件预览已变更，请重新确认。');
    check(/\.json$/i.test(file), '请将摘要保存为 JSON 文件。');
    try {
      await writeFile(file, source.summary, { encoding: 'utf8', mode: 0o600, flag: 'wx' });
    } catch {
      throw Error('未能保存摘要，请选择有写入权限且不存在的新文件。');
    }
    return true;
  }
}
