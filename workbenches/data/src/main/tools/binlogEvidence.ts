import type { BinlogEvent, BinlogReport as DriverReport } from '@host/sdk/binlog';
import type { BinlogReport } from '@host/src/shared/types/binlog';

function groupKey(event: Pick<BinlogEvent, 'database' | 'table' | 'operation'>) {
  return JSON.stringify([event.database, event.table, event.operation]);
}

/** Track transaction boundaries in the authorized range before applying an operation filter. */
export class BinlogEvidence {
  private active?: { start: number; counts: Map<string, number> };
  private confirmed = new Map<string, number>();
  private seen = 0;

  constructor(private next: number, private end: number) {}

  observe(event: BinlogEvent, matched: boolean) {
    this.seen++;
    const type = event.eventType.toLowerCase();
    if (event.position !== this.next || event.endPosition <= event.position) this.active = undefined;
    this.next = event.endPosition;

    // Only a complete, contiguous XID within this range can confirm earlier events.
    if (type === 'xid') {
      if (this.active && this.next <= this.end) {
        for (const [key, n] of this.active.counts) this.confirmed.set(key, (this.confirmed.get(key) ?? 0) + n);
        this.active = undefined;
      }
      return;
    }
    if (type === 'query') {
      this.active = this.next <= this.end && /^(?:use\s+(?:\x60[^\x60]+\x60|[^\s;]+)\s*;\s*)?BEGIN\s*;?$/i.test(event.info.trim())
        ? { start: event.position, counts: new Map() } : undefined;
      return;
    }
    if (type === 'table_map' || type === 'rows_query') return;
    if (!/^(?:write|update|delete)_rows(?:_v[12])?$/.test(type)) {
      this.active = undefined;
      return;
    }
    if (this.active && event.operation && matched) {
      const key = groupKey(event);
      this.active.counts.set(key, (this.active.counts.get(key) ?? 0) + 1);
    }
  }

  finish(report: DriverReport): BinlogReport {
    const observed = this.seen === report.scanned && Math.min(this.next, this.end) === report.coveredUntil;
    return { ...report, groups: report.groups.map(group => {
      const key = groupKey(group);
      const confirmedEvents = observed ? this.confirmed.get(key) ?? 0 : 0;
      const pendingEvents = observed ? this.active?.counts.get(key) ?? 0 : 0;
      if (confirmedEvents + pendingEvents > group.count) throw Error('事务证据与事件计数不一致，请重新扫描。');
      return { ...group, confirmedEvents, pendingEvents, pendingFrom: pendingEvents ? this.active?.start : undefined };
    }) };
  }
}
