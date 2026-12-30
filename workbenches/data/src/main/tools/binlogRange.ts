import { BINLOG_SCAN_MAX_EVENTS, type BinlogReport } from '@host/src/shared/types/binlog';

/** Rebuild an allowlist in the main process. No renderer-provided strings enter the JSON file. */
export function redactedBinlogReport(report:BinlogReport):string {
  const invalid = () => { throw new Error('摘要无效，请重新扫描后导出。'); };
  const number = (n:number, min = 0, max = 0xffffffff) =>
    Number.isSafeInteger(n) && n >= min && n <= max ? n : invalid();
  if (!report || !Array.isArray(report.groups) || !report.counts ||
      !['complete','cancelled','expired','limit','error'].includes(report.status)) return invalid();
  const position = number(report.position,4);
  const endPosition = number(report.endPosition,position+1);
  const coveredUntil = number(report.coveredUntil,position,endPosition);
  const scanned = number(report.scanned,0,BINLOG_SCAN_MAX_EVENTS);
  const matched = number(report.matched,0,scanned);
  if ((report.status === 'complete') !== (coveredUntil === endPosition) || report.groups.length > matched) return invalid();
  const aliases = new Map<string,number>();
  const counts = {INSERT:0,UPDATE:0,DELETE:0};
  const groups = report.groups.map(group=>{
    if (!group || !['INSERT','UPDATE','DELETE'].includes(group.operation)) return invalid();
    const {operation, database, table} = group;
    const count = number(group.count,1,matched);
    counts[operation] += count;
    let object = '未知';
    if (typeof database === 'string' && typeof table === 'string') {
      const key = JSON.stringify([database,table]);
      if (!aliases.has(key)) aliases.set(key,aliases.size+1);
      object = '对象 '+aliases.get(key);
    }
    const firstPosition = number(group.firstPosition,position,coveredUntil-1);
    const lastPosition = number(group.lastPosition,firstPosition,coveredUntil-1);
    const confirmedEvents = number(group.confirmedEvents,0,count);
    const pendingEvents = number(group.pendingEvents,0,count - confirmedEvents);
    const pendingFrom = pendingEvents ? number(group.pendingFrom!,position,lastPosition) : undefined;
    if (pendingEvents === 0 && group.pendingFrom !== undefined) return invalid();
    return {object, operation, count, firstPosition, lastPosition, confirmedEvents, pendingEvents, pendingFrom,
      unknownEvents: count - confirmedEvents - pendingEvents};
  });
  if (counts.INSERT+counts.UPDATE+counts.DELETE > matched || counts.INSERT !== report.counts.INSERT ||
      counts.UPDATE !== report.counts.UPDATE || counts.DELETE !== report.counts.DELETE) return invalid();
  return JSON.stringify({
    unit:'events', position, endPosition, coveredUntil, status:report.status,
    scanned, matched, counts, groups,
  },null,2);
}
