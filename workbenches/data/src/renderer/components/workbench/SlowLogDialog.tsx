import React, { useEffect, useMemo, useRef, useState } from 'react';
import type { SlowLogFormat, SlowLogIssue, SlowLogProgress, SlowLogReport, SlowLogWindow } from '@host/src/shared/types/slowLog';
import { formatError } from '@host/src/shared/utils/formatters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';

const issueText: Record<SlowLogIssue, string> = {
  encoding:'非 UTF-8 或二进制行', large:'超长行或语句', metrics:'计时或计数无效',
  statement:'语句缺失、不完整或格式不支持', timing:'仅有计时，无法归类', json:'JSON 记录无效',
};
const number = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 3 });
const bytes = (n: number) => number.format(n / 1048576) + ' MiB';
const formats = { mysql: 'MySQL 文本慢日志', postgresql: 'PostgreSQL 文本 / JSON 行日志' };
const sorts = { totalMs:'累计耗时', maxMs:'最大耗时', count:'执行次数', lockMs:'累计锁耗时', examined:'扫描行数', sent:'返回行数' };
type Sort = keyof typeof sorts;

const localTime = new Intl.DateTimeFormat('zh-CN', {
  year:'numeric', month:'2-digit', day:'2-digit', hour:'2-digit', minute:'2-digit', second:'2-digit',
  fractionalSecondDigits:3, hourCycle:'h23', timeZoneName:'shortOffset',
});
function LogTime({at}: {at: number | null}) {
  if (at === null) return <span className="text-[var(--cb-secondary)]">时间未知</span>;
  return <time className="tabular-nums" dateTime={new Date(at).toISOString()}>{localTime.format(at)}</time>;
}

function matchesRequest(report: SlowLogReport, format: SlowLogFormat, range: SlowLogWindow | null) {
  if (report.format !== format || (range === null ? report.window !== null :
      report.window?.from !== range.from || report.window.to !== range.to)) return false;
  if (!Number.isSafeInteger(report.unknownTime) || report.unknownTime < 0 ||
      !Number.isSafeInteger(report.outsideWindow) || report.outsideWindow < 0 ||
      (range === null && report.outsideWindow !== 0)) return false;
  const validTime = (at: number | null) => at === null ? range === null :
    Number.isSafeInteger(at) && Number.isFinite(new Date(at).getTime()) && (!range || (at >= range.from && at < range.to));
  return Array.isArray(report.groups) && report.groups.every(g => validTime(g.firstAt) && validTime(g.slowestAt));
}

interface Props {
  initial: SlowLogFormat;
  range: SlowLogWindow | null;
  onClose(): void;
}

export function SlowLogDialog({ initial, range, onClose }: Props) {
  const [format, setFormat] = useState(initial);
  const [report, setReport] = useState<SlowLogReport>();
  const [busy, setBusy] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [progress, setProgress] = useState<SlowLogProgress>();
  const [error, setError] = useState('');
  const [revision, setRevision] = useState(0);
  const choose = useRef<HTMLButtonElement>(null);
  const pending = useRef<string | null>(null);
  const stopped = useRef(false);
  useEffect(() => {
    const api = getApi().sql;
    const unsubscribe = api.onSlowLogProgress(next => {
      if (pending.current === next.requestId) setProgress(next);
    });
    return () => {
      unsubscribe();
      if (pending.current) void api.cancelQuery(pending.current).catch(() => {});
      pending.current = null;
    };
  }, []);

  async function load() {
    if (pending.current) return;
    const requestId = crypto.randomUUID();
    pending.current = requestId;
    stopped.current = false;
    setError(''); setProgress(undefined); setBusy(true); setStopping(false);
    try {
      const next = await getApi().sql.slowLog({ requestId, format, window:range });
      if (pending.current !== requestId || next === null || stopped.current) return;
      if (!matchesRequest(next, format, range)) throw Error('慢日志报告与所选格式或时间范围不符。');
      setReport(next);
      setRevision(value => value + 1);
    } catch (err) {
      if (pending.current === requestId && !stopped.current) setError(formatError(err));
    } finally {
      if (pending.current === requestId) {
        if (stopped.current) setError('本次分析已取消。');
        pending.current = null;
        setBusy(false);
      }
    }
  }
  function cancel() {
    if (!pending.current) return;
    stopped.current = true;
    setStopping(true);
    void getApi().sql.cancelQuery(pending.current).catch(() => {});
  }

  return <Dialog open title={range ? '同一时段慢日志' : '历史慢日志'} width={1000} onClose={onClose} initialFocusRef={choose}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        {range && <div className="space-y-1" role="group" aria-label="核对时间范围">
          <p><strong>锁采样时间</strong> · <LogTime at={(range.from + range.to) / 2}/>（本机时间）</p>
          <div className="flex flex-wrap items-center gap-1">
            <strong>核对范围</strong><LogTime at={range.from}/>至<LogTime at={range.to}/>
            <span>（含起点，不含终点）</span>
          </div>
          <p className="text-[var(--cb-secondary)]">
            时间接近不代表因果关系。请核对服务器与本机的时钟偏差，日志可能包含其他库的操作。
          </p>
        </div>}
        <div className="flex flex-wrap items-end gap-3">
          <Field label="日志格式">
            <Select disabled={busy || range !== null} value={format} onChange={e => setFormat(e.target.value as SlowLogFormat)}>
              <option value="mysql">{formats.mysql}</option>
              <option value="postgresql">{formats.postgresql}</option>
            </Select>
          </Field>
          <p className="text-[var(--cb-secondary)] flex-1 min-w-48">
            选择已轮换的 UTF-8 本地文件，最多 1 GiB。
            {range ? '仅统计时间已知且在范围内的语句。' : '统计覆盖整份文件，可能包含其他库。'}
            SQL 原文、标识符和参数留在本机。
          </p>
        </div>
        {error && <Alert tone={stopped.current ? 'warning' : 'danger'}>{error}{report && ' 下方保留上次成功读取的结果。'}</Alert>}
        {busy && <p role="status">{stopping ? '正在取消…' : progress
          ? '已读取 ' + bytes(progress.read) + ' / ' + bytes(progress.size) : '等待选择或读取文件…'}</p>}
        {report && <Results key={revision} report={report}/>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={onClose}>关闭日志</Button>
      {busy && <Button onClick={cancel} disabled={stopping}>取消读取</Button>}
      <Button ref={choose} variant="primary" busy={busy} onClick={() => void load()}>{report ? '另选慢日志' : '选择慢日志文件'}</Button>
    </DialogFooter>
  </Dialog>;
}

function Results({report}: {report: SlowLogReport}) {
  const [sort, setSort] = useState<Sort>('totalMs');
  const [operation, setOperation] = useState('');
  const [page, setPage] = useState(0);
  const groups = useMemo(() => report.groups.filter(g => !operation || operation === g.operation)
    .sort((a,b) => (b[sort] ?? 0) - (a[sort] ?? 0)), [report, sort, operation]);
  const warnings = (Object.keys(issueText) as SlowLogIssue[]).filter(key => report.issues[key]);
  const mysql = report.format === 'mysql';
  return <>
    <p><strong>{formats[report.format]}</strong> · {bytes(report.size)} · {number.format(report.lines)} 行 · {report.window ? '范围内' : '全文件'} {number.format(report.count)} 条语句 · {number.format(report.groups.length)} 种指纹 · 累计 {number.format(report.totalMs)} ms</p>
    <p className="text-[var(--cb-secondary)]">
      {report.window && <><span>范围外 {number.format(report.outsideWindow)} 条</span> · </>}
      <span>时间未知 {number.format(report.unknownTime)} 条</span>
      {report.window ? '，均未纳入本次统计。' : '，已纳入全文件统计。'}
    </p>
    {!!warnings.length && <Alert tone="warning">
      <div>全文件未纳入指纹统计的记录或行<br/>{warnings.map(key => issueText[key] + ' ' + report.issues[key]).join(' · ')}
        {report.issues.timing > 0 && '（累计 ' + number.format(report.timingOnlyMs) + ' ms）'}
        <details><summary>查看前 20 个问题位置</summary>
          {report.examples.map(({line,issue},i) => <p key={i}>第 {line} 行 · {issueText[issue]}</p>)}
        </details>
      </div>
    </Alert>}
    <p className="text-[var(--cb-secondary)]">全文件另有 {report.ignoredLines} 行未参与解析，可能包含文件头、普通日志或不支持的格式。
      {!mysql && ' PostgreSQL 仅统计 duration 中的 statement 和 execute，不提供锁耗时或行数。'}</p>
    {!report.count ? <Alert tone="warning">{report.window && (report.unknownTime || report.outsideWindow)
      ? '该时段内没有可归类的语句，请核对日志时间和所选范围。'
      : '没有识别到可归类的语句，请核对日志格式和采集设置。'}</Alert> : <>
      <div className="flex flex-wrap gap-2 items-end">
        <Field label="语句类型">
          <Select size="sm" value={operation} onChange={e => {setOperation(e.target.value); setPage(0);}}>
            <option value="">全部</option>
            {[...new Set(report.groups.map(g => g.operation))].sort().map(op => <option key={op}>{op}</option>)}
          </Select>
        </Field>
        <Field label="降序排列">
          <Select size="sm" value={sort} onChange={e => {setSort(e.target.value as Sort); setPage(0);}}>
            {(Object.keys(sorts) as Sort[]).slice(0,mysql ? 6 : 3).map(key => <option value={key} key={key}>{sorts[key]}</option>)}
          </Select>
        </Field>
        <span className="ml-auto">{page+1}–{Math.min(page+50,groups.length)} / {groups.length} 组</span>
        {groups.length > 50 && <>
          <Button size="sm" disabled={!page} onClick={() => setPage(page-50)}>上一页</Button>
          <Button size="sm" disabled={page+50>=groups.length} onClick={() => setPage(page+50)}>下一页</Button>
        </>}
      </div>
      <div className="max-h-[40vh] overflow-auto border border-[var(--cb-border)]" role="region" aria-label="慢日志明细" tabIndex={0}>
        <table className="cbui-table tabular-nums whitespace-nowrap" aria-label="慢日志指纹">
          <thead className="sticky top-0"><tr>
            <th>指纹 / 脱敏结构</th><th>次数</th><th>累计 ms</th><th>平均 ms</th><th>最大 ms</th>
            {mysql && <><th>锁耗时 ms</th><th>扫描行</th><th>返回行</th></>}
            <th>首条时间 / 行号</th><th>最慢时间 / 行号</th>
          </tr></thead>
          <tbody>{groups.slice(page,page+50).map(group => <tr key={group.fingerprint}>
            <td className="max-w-64 whitespace-normal"><code className="select-text">{group.fingerprint.slice(0,12)}</code>
              <p className="text-[var(--cb-secondary)]">{group.pattern}</p></td>
            <td>{group.count}</td><td>{number.format(group.totalMs)}</td>
            <td>{number.format(group.totalMs/group.count)}</td><td>{number.format(group.maxMs)}</td>
            {mysql && <><td>{number.format(group.lockMs!)}</td><td>{group.examined}</td><td>{group.sent}</td></>}
            <td><LogTime at={group.firstAt}/><div>第 {group.firstLine} 行</div></td>
            <td><LogTime at={group.slowestAt}/><div>第 {group.slowestLine} 行</div></td>
          </tr>)}</tbody>
        </table>
      </div>
      <p className="text-[var(--cb-secondary)]">时间按本机时区显示，首条按原文件行序确定，可按行号回查。指纹仅在本次分析中有效。结构最多显示 32 个词元，… 代表标识符或省略内容，? 代表值。</p>
    </>}
  </>;
}
