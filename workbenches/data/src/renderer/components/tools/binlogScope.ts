import type { BinlogReport } from '@host/src/shared/types/binlog';

export interface BinlogTable { database: string; table: string }

export function matchesTable(event: Partial<BinlogTable>, target?: BinlogTable) {
  return !target || (event.database === target.database && event.table === target.table);
}

/** Preserve the scanned interval and completion state, restrict only recognized changes. */
export function tableReport(report: BinlogReport, target?: BinlogTable): BinlogReport {
  if (!target) return report;
  const groups = report.groups.filter(group => matchesTable(group, target));
  const counts = { INSERT: 0, UPDATE: 0, DELETE: 0 };
  for (const group of groups) counts[group.operation] += group.count;
  return { ...report, groups, counts, matched: counts.INSERT + counts.UPDATE + counts.DELETE };
}
