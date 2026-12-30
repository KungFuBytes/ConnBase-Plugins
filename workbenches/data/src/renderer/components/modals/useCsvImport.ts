import { useLayoutEffect, useRef, useState } from 'react';
import type { IoProgress } from '@host/src/shared/types/transfer';
import type { CsvStreamRequest, ImportResult, ImportTarget } from '@host/src/shared/types/workspace';
import { getApi } from '@host/src/renderer/services/api';

type CsvTarget = Omit<ImportTarget, 'format'>;
type Payload<T> = T extends { action: 'discard' | 'discard-review' } ? never
  : T extends CsvStreamRequest ? Omit<T, keyof ImportTarget | 'requestId'> : never;
type Command = Payload<CsvStreamRequest>;
type Grant = { action: 'discard' | 'discard-review'; token: string };
type Job = { requestId: string; phase: IoProgress['phase']; stopping: boolean; action: Command['action'] };

function progressText(progress: IoProgress, action: Job['action']) {
  if (progress.phase === 'commit') return action === 'export-review' ? '正在保存，无法停止。' : '正在提交，无法停止。';
  if (action === 'export-review') {
    const total = progress.total ? ' / ' + progress.total.toLocaleString('zh-CN') : '';
    return '导出 Excel · ' + progress.rows.toLocaleString('zh-CN') + total + ' 条';
  }
  const phase = progress.phase === 'write' ? '事务写入与回读' : action === 'compare' ? '核对差异'
    : action === 'page' ? '读取差异页' : action === 'update' ? '复核原值' : action === 'apply' ? '全量校验' : '扫描文件';
  const total = progress.total ? ' / ' + progress.total.toLocaleString('zh-CN') : '';
  return `${phase} · ${progress.rows.toLocaleString('zh-CN')}${total} 行`;
}

export function useCsvImport(target: CsvTarget, enabled: boolean) {
  const active = useRef<Job | null>(null);
  const grant = useRef<Grant | undefined>(undefined);
  const [progress, setProgress] = useState('');
  const [stopping, setStopping] = useState(false);
  const [committing, setCommitting] = useState(false);

  function release(value?: Grant) {
    if (!value) return;
    void getApi().io.importCsvStream({
      ...target, format: 'csv', requestId: crypto.randomUUID(), ...value,
    }).catch(() => {});
  }

  function discard() {
    release(grant.current);
    grant.current = undefined;
  }

  // ImportDialog is keyed by the target. Disabling the stream also ends its session.
  useLayoutEffect(() => {
    if (!enabled) return;
    const io = getApi().io;
    const remove = io.onProgress(event => {
      const job = active.current;
      if (!job || event.requestId !== job.requestId || job.phase === 'commit' ||
          (event.phase === 'export' && job.action !== 'export-review')) return;
      job.phase = event.phase;
      setCommitting(event.phase === 'commit');
      setProgress(progressText(event, job.action));
    });
    return () => {
      remove();
      const job = active.current;
      active.current = null;
      if (job && job.phase !== 'commit' && !job.stopping) void io.cancelJob(job.requestId).catch(() => {});
      discard();
    };
  }, [enabled]);

  async function run(command: Command): Promise<ImportResult | undefined> {
    if (!enabled || active.current) return;
    const previous = grant.current;
    const { action } = command;
    const cleanup = action === 'preview' || action === 'apply' ? 'discard' : 'discard-review';
    if ('token' in command ? previous?.token !== command.token || previous.action !== cleanup : previous !== undefined)
      throw Error('文件或报告已失效，请重新选择。');
    const io = getApi().io;
    const requestId = crypto.randomUUID();
    const job: Job = { requestId, phase: 'preview', stopping: false, action };
    active.current = job;
    setStopping(false);
    setCommitting(false);
    setProgress(action === 'export-review' ? '请选择 Excel 保存位置…'
      : action === 'save-review' ? '正在保存续做任务…'
      : action === 'review-task' || action === 'forget-review' ? '正在读取本机任务…'
      : action === 'apply' ? '正在准备全量校验…' : action === 'compare' ? '正在核对差异…'
      : action === 'update' ? '正在复核原值…' : action === 'page' ? '正在读取差异页…' : '请选择 UTF-8 CSV 文件…');
    try {
      // Consume the grant while a request is in flight. Pages keep the report token and compare rotates it.
      grant.current = undefined;
      const result = await io.importCsvStream({
        ...target, format: 'csv', requestId, ...command,
      });
      // Saving a task or report borrows the lease. Neither grants permission to update.
      if (action === 'export-review' || action === 'save-review') {
        const retained = result.reviewExpired ? undefined : previous;
        if (active.current !== job) {
          release(retained);
          return;
        }
        grant.current = retained;
        return result;
      }
      const token = action === 'page' ? command.token :
        action === 'preview' || action === 'review-preview' || action === 'resume-review' ? result.preview?.token :
        action === 'compare' && result.success ? result.csvReview?.token :
        (action === 'apply' || action === 'compare') && result.canRemap ? command.token : undefined;
      const next: Grant | undefined = token ? { action: cleanup, token } : undefined;
      if (active.current !== job) {
        release(next);
        return;
      }
      if (result.canceled || (job.stopping && next)) {
        release(next);
        return { success: false, canceled: true };
      }
      grant.current = next;
      return result;
    } catch (error) {
      if ((action === 'export-review' || action === 'save-review') && active.current === job) grant.current = previous;
      else release(previous);
      if (active.current === job) throw error;
    } finally {
      if (active.current === job) {
        active.current = null;
        setProgress('');
      }
    }
  }

  async function stop() {
    const job = active.current;
    if (!job || job.stopping || job.phase === 'commit') return;
    job.stopping = true;
    setStopping(true);
    try {
      await getApi().io.cancelJob(job.requestId);
    } catch {
      if (active.current !== job || active.current.phase === 'commit') return;
      job.stopping = false;
      setStopping(false);
      setProgress('停止请求失败，请重试或等待操作结果。');
    }
  }

  return { run, stop, discard, committing, stopping, progress: stopping && !committing ? '正在停止，请等待操作结果…' : progress };
}
