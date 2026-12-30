import { randomBytes } from 'node:crypto';
import { lstat, open } from 'node:fs/promises';
import type { SlowLogFormat, SlowLogGroup, SlowLogIssue, SlowLogReport, SlowLogRequest, SlowLogWindow } from '@host/src/shared/types/slowLog';
import { fingerprintSql } from './slowLogFingerprint';

const MiB = 1024 * 1024;
const maxLine = 256 * 1024;
class SlowLogError extends Error {}
function check(valid: unknown, message: string): asserts valid {
  if (!valid) throw new SlowLogError(message);
}

const latestTime = 253402300799999;
function exact(value: unknown, keys: string[]) {
  return !!value && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(k => Object.hasOwn(value,k));
}
function validateWindow(window: SlowLogWindow | null) {
  check(window === null || (exact(window,['from','to']) && Number.isSafeInteger(window.from) &&
    Number.isSafeInteger(window.to) && window.from >= 0 && window.to <= latestTime &&
    window.from < window.to && window.to - window.from <= 30 * 60 * 1000),
  '慢日志时间范围无效，请选择不超过 30 分钟的时间段。');
}

export function validateSlowLogRequest(value: unknown): asserts value is SlowLogRequest {
  const req = value as SlowLogRequest;
  check(exact(req,['requestId','format','window']) &&
    (req.format === 'mysql' || req.format === 'postgresql') && typeof req.requestId === 'string' &&
    /^[a-zA-Z0-9_-]{1,80}$/.test(req.requestId), '慢日志只接受格式、时间范围与任务编号，请通过文件选择器打开。');
  validateWindow(req.window);
}

interface RecordStart {
  line: number;
  ms: number;
  at: number | null;
  lockMs?: number;
  sent?: number;
  examined?: number;
}

function millis(value: string, factor = 1) {
  if (!/^\d{1,12}(?:\.\d{1,9})?$/.test(value)) return NaN;
  const result = Number(value) * factor;
  return Number.isFinite(result) && result <= 1e12 ? result : NaN;
}

// Never let Date.parse guess a zone, normalize invalid dates or round a
// microsecond timestamp into the next window. PG text can have a PID after it.
const logTime = /^(\d{4})-(\d\d)-(\d\d)[T ](\d\d):(\d\d):(\d\d)(?:\.(\d{1,9}))? ?(Z|UTC|[+-]\d\d(?::?\d\d)?)(?=$|[ \t])/;
function timestamp(value: unknown, prefix = false): number | null {
  if (typeof value !== 'string') return null;
  const match = logTime.exec(value);
  if (!match || (!prefix && match[0].length !== value.length)) return null;
  const [,year,month,day,hour,minute,second,fraction='',zone] = match;
  const ms = Number(fraction.padEnd(3,'0').slice(0,3));
  const local = Date.UTC(+year,+month-1,+day,+hour,+minute,+second,ms);
  const date = new Date(local);
  if (+hour > 23 || +minute > 59 || +second > 59 || date.getUTCFullYear() !== +year ||
      date.getUTCMonth() !== +month-1 || date.getUTCDate() !== +day) return null;
  let offset = 0;
  if (zone !== 'Z' && zone !== 'UTC') {
    const hours = Number(zone.slice(1,3)), minutes = zone.length === 3 ? 0 : Number(zone.slice(-2));
    if (minutes > 59 || hours*60 + minutes > 14*60) return null;
    offset = (hours*60 + minutes) * 60000 * (zone[0] === '+' ? 1 : -1);
  }
  const at = local - offset;
  return at < 0 || at > latestTime ? null : at;
}

function metrics(line: string, n: number, at: number | null): RecordStart | undefined {
  const fields = /^#\s*Query_time:\s*(\S+)\s+Lock_time:\s*(\S+)\s+Rows_sent:\s*(\d+)\s+Rows_examined:\s*(\d+)(?:\s|$)/i.exec(line);
  if (!fields) return;
  const ms = millis(fields[1], 1000), lockMs = millis(fields[2], 1000);
  const sent = Number(fields[3]), examined = Number(fields[4]);
  if (!Number.isFinite(ms) || !Number.isFinite(lockMs) || !Number.isSafeInteger(sent) || !Number.isSafeInteger(examined)) return;
  return { line: n, ms, lockMs, sent, examined, at };
}

// A MySQL FILE entry ends at an unquoted semicolon. A line starting with
// "# Query_time" can still be part of the SQL. Scan each line only once.
class MysqlBoundary {
  private quote = '';
  private ended = false;
  get complete() { return this.ended && !this.quote; }

  scan(line: string) {
    for (let i = 0; i < line.length; i++) {
      const c = line[i], next = line[i+1];
      if (this.quote === '*/') {
        if (c === '*' && next === '/') { this.quote = ''; i++; }
      } else if (this.quote) {
        if (c === '\\' || (c === this.quote && next === this.quote)) i++;
        else if (c === this.quote) this.quote = '';
      } else if (c === '#' || (c === '-' && next === '-' && /\s/.test(line[i+2] ?? ' '))) {
        break;
      } else if (c === '/' && next === '*') {
        this.quote = '*/';
        i++;
      } else if (c === "'" || c === '"' || c === '`') this.quote = c;
      else if (c === ';') this.ended = true;
    }
  }
}

// Match the first server message field, never a LOG token inside e.g. DETAIL parameters.
const postgresField = /(?:^|\s)(LOG|DEBUG[1-5]?|INFO|NOTICE|WARNING|ERROR|FATAL|PANIC|DETAIL|HINT|QUERY|CONTEXT|LOCATION|STATEMENT|BACKTRACE):\s+/i;

type Metrics = Pick<SlowLogGroup, 'sent' | 'examined' | 'lockMs'>;
function addMetrics(totals: Metrics, sample: RecordStart) {
  for (const field of ['sent','examined','lockMs'] as const) {
    const value = sample[field];
    if (value === undefined) continue;
    const sum = (totals[field] ?? 0) + value;
    check(sum <= Number.MAX_SAFE_INTEGER, '统计值超过精确计数上限，请缩小慢日志范围。');
    totals[field] = sum;
  }
}

function collector(format: SlowLogFormat, size: number, window: SlowLogWindow | null) {
  const report: SlowLogReport = {
    window, unknownTime: 0, outsideWindow: 0,
    format, size, count: 0, totalMs: 0, lines: 0, ignoredLines: 0, timingOnlyMs: 0, groups: [],
    issues: { encoding: 0, large: 0, metrics: 0, statement: 0, timing: 0, json: 0 }, examples: [],
  };
  const key = randomBytes(32);
  const all = new Map<string, Metrics & {group?: SlowLogGroup}>();
  let classified = 0, totalMs = 0;
  let current: RecordStart | undefined;
  let boundary: MysqlBoundary | undefined;
  let awaitingMetrics = 0;
  let mysqlAt: number | null = null;
  let sql: string[] = [];
  let length = 0;
  function issue(reason: SlowLogIssue, line = report.lines) {
    report.issues[reason]++;
    if (report.examples.length < 20) report.examples.push({ line, issue: reason });
  }
  function discard() { current = undefined; boundary = undefined; sql = []; length = 0; }
  function append(text: string) {
    length += text.length + 1;
    if (length > maxLine) {
      issue('large', current?.line);
      discard();
    } else {
      boundary?.scan(text);
      sql.push(text);
    }
  }
  function finish() {
    if (!current) return;
    const sample = current;
    const signature = fingerprintSql(sql.join('\n'), format, key);
    discard();
    if (!signature) { issue('statement', sample.line); return; }
    const { ms, line, at } = sample;
    // The file budget applies even when no statement falls inside the window.
    const totals = all.get(signature.fingerprint) ?? {};
    addMetrics(totals, sample);
    all.set(signature.fingerprint, totals);
    classified++;
    totalMs += ms;
    check(all.size <= 10000 && classified <= 500000 && totalMs <= Number.MAX_SAFE_INTEGER,
      '超过 1 万种指纹、50 万条语句或累计耗时上限，请缩小慢日志范围。');
    if (at === null) report.unknownTime++;
    if (window && (at === null || at < window.from || at >= window.to)) {
      if (at !== null) report.outsideWindow++;
      return;
    }
    const group = totals.group ??= {
      ...signature, count: 0, totalMs: 0, maxMs: 0, firstLine: line, slowestLine: line, firstAt: at, slowestAt: at,
    };
    if (ms > group.maxMs) { group.slowestLine = line; group.slowestAt = at; group.maxMs = ms; }
    group.count++;
    group.totalMs += ms;
    addMetrics(group, sample);
    report.count++;
    report.totalMs += ms;
  }

  function mysql(text: string) {
    if (current && boundary && !boundary.complete) {
      append(text);
      return;
    }
    // FLUSH SLOW LOGS appends the server banner and column header to the current file.
    if ((!current || boundary?.complete) && text.includes(', Version: ') && text.includes('started with:')) {
      finish();
      mysqlAt = null;
      report.ignoredLines++;
      return;
    }
    if (/^#\s*Time:/i.test(text)) {
      finish();
      if (awaitingMetrics) issue('metrics', awaitingMetrics);
      awaitingMetrics = report.lines;
      mysqlAt = timestamp(text.replace(/^#\s*Time:\s*/i,'').trimEnd());
      return;
    }
    if (/^#\s*User@Host:/i.test(text)) {
      finish();
      // Only one optional User@Host header can separate Time and Query_time.
      if (awaitingMetrics !== report.lines - 1) mysqlAt = null;
      awaitingMetrics ||= report.lines;
      return;
    }
    if (/^#\s*Query_time\b/i.test(text)) {
      finish();
      awaitingMetrics = 0;
      current = metrics(text, report.lines, mysqlAt);
      mysqlAt = null;
      if (!current) issue('metrics');
      return;
    }
    if (!current) { mysqlAt = null; report.ignoredLines++; return; }
    if (!sql.length && /^use\s/i.test(text) && text.trimEnd().endsWith(';')) return;
    boundary ??= new MysqlBoundary();
    if (!sql.length && /^SET timestamp=\d+(?:\.\d+)?;\s*$/i.test(text)) return;
    append(text);
  }

  function postgres(text: string) {
    if (text.startsWith('\t')) {
      if (current) append(text.slice(1));
      else report.ignoredLines++;
      return;
    }
    finish();
    const json = text.trimStart().startsWith('{');
    let message: string;
    let at: number | null;
    if (json) {
      try {
        const row: unknown = JSON.parse(text);
        if (!row || typeof row !== 'object' || !('message' in row) || typeof row.message !== 'string') {
          issue('json'); return;
        }
        if ('error_severity' in row && row.error_severity !== 'LOG') { report.ignoredLines++; return; }
        at = 'timestamp' in row ? timestamp(row.timestamp) : null;
        message = row.message;
      } catch { issue('json'); return; }
    } else {
      const prefix = postgresField.exec(text);
      if (!prefix || prefix[1].toUpperCase() !== 'LOG') { report.ignoredLines++; return; }
      at = timestamp(text.slice(0,prefix.index),true);
      message = text.slice(prefix.index + prefix[0].length);
    }
    if (!/^duration:/i.test(message)) { report.ignoredLines++; return; }
    const duration = /^duration:\s*(\S+)\s+ms(?:\s+|$)/i.exec(message);
    const ms = duration && millis(duration[1]);
    if (!duration || ms === null || !Number.isFinite(ms)) { issue('metrics'); return; }
    const rest = message.slice(duration[0].length);
    if (/^(?:bind|parse)\b/i.test(rest)) { report.ignoredLines++; return; }
    const tag = /^(?:statement|execute\s+[^:\r\n]{1,256}):\s*/i.exec(rest);
    if (!tag) { report.timingOnlyMs += ms; issue('timing'); return; }
    current = { line: report.lines, ms, at };
    append(rest.slice(tag[0].length));
    if (json) finish();
  }

  return {
    line(text: string | undefined, failure?: SlowLogIssue, continuation = false) {
      report.lines++;
      if (text === undefined) {
        awaitingMetrics = 0;
        mysqlAt = null;
        // A damaged physical line might belong to an unfinished multiline statement.
        if (current && (format === 'postgresql' ? !continuation : boundary?.complete)) finish();
        else discard();
        issue(failure ?? 'encoding');
      } else if (format === 'mysql') mysql(text);
      else postgres(text);
    },
    end() {
      finish();
      if (awaitingMetrics) issue('metrics', awaitingMetrics);
      report.groups = [...all.values()].flatMap(item => item.group ?? []).sort((a,b) => b.totalMs - a.totalMs);
      return report;
    },
  };
}

/** Native-picker paths only. Read at most one chunk plus the current line and statement. */
export async function readSlowLog(path: string, format: SlowLogFormat, window: SlowLogWindow | null, active: () => void = () => {},
  progress: (read: number, size: number) => void = () => {}) {
  validateWindow(window);
  const scope = window && {from:window.from, to:window.to};
  check((format === 'mysql' || format === 'postgresql') && !/^[\\/]{2}/.test(path), '请选择本地普通文件。');
  try {
    active();
    const before = await lstat(path, { bigint: true });
    check(before.isFile(), '请选择本地普通文件。');
    check(before.size > 0n && before.size <= BigInt(1024 * MiB), '文件为空或超过 1 GiB 读取上限。');
    const handle = await open(path, 'r');
    try {
      const original = await handle.stat({ bigint: true });
      const changed = '文件已变化，请选择轮换后不再写入的日志副本。';
      const same = (info: typeof original) => original.isFile() && info.isFile() && original.ino === info.ino &&
        original.size === info.size && original.mtimeNs === info.mtimeNs && original.birthtimeNs === info.birthtimeNs;
      check(same(before) && (before.dev === original.dev || (process.platform === 'win32' && before.dev === 0n)), changed);
      const size = Number(original.size);
      const decoder = new TextDecoder('utf-8', { fatal: true });
      const buffer = Buffer.alloc(maxLine);
      const line = Buffer.alloc(maxLine);
      const stats = collector(format, size, scope);
      let offset = 0, used = 0, lastProgress = 0;
      function finishLine() {
        const continuation = used > 0 && line[0] === 9;
        if (used > maxLine) stats.line(undefined, 'large', continuation);
        else {
          let text: string | undefined;
          try { text = decoder.decode(line.subarray(0, used)).replace(/\r$/, ''); }
          catch { /* Count invalid UTF-8 without returning the offending bytes. */ }
          stats.line(text?.includes('\0') ? undefined : text, undefined, continuation);
        }
        used = 0;
      }
      while (offset < size) {
        active();
        const { bytesRead } = await handle.read(buffer, 0, Math.min(size - offset, buffer.length), offset);
        check(bytesRead > 0, changed);
        const chunk = buffer.subarray(0, bytesRead);
        let start = 0;
        while (start < bytesRead) {
          const end = chunk.indexOf(10, start);
          const until = end < 0 ? bytesRead : end;
          if (used + until - start <= maxLine) chunk.copy(line, used, start, until);
          used += until - start;
          if (end < 0) break;
          finishLine();
          start = end + 1;
        }
        offset += bytesRead;
        if (Date.now() - lastProgress >= 150 || offset === size) {
          progress(offset, size);
          lastProgress = Date.now();
        }
      }
      if (used) finishLine();
      const current = await handle.stat({ bigint: true });
      const after = await lstat(path, { bigint: true });
      check(same(current) && current.dev === original.dev && same(after) && after.dev === before.dev, changed);
      active();
      return stats.end();
    } finally { await handle.close(); }
  } catch (error) {
    active();
    if (error instanceof SlowLogError) throw error;
    throw Error('读取慢日志失败，请检查本地文件和读取权限。');
  }
}
