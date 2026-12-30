import React from 'react';
import { comparisonLabels, comparisonRightName, type ComparedRow, type ComparisonMapping } from '@host/src/shared/types/rowComparison';

export function fieldLabelParts(name: string, mapping?: ComparisonMapping) {
  if (!mapping || mapping.kind === 'names') return [name];
  const label = name + ' → ' + comparisonRightName(mapping, name);
  const change = mapping.pairs.find(p => p.left === name)?.conversion;
  return change ? [label, '（' + change.from + ' → ' + change.to + '）'] : [label];
}

export function fieldLabel(name: string, mapping?: ComparisonMapping) {
  return fieldLabelParts(name,mapping).join('');
}

function values(row: ComparedRow, side: 'left' | 'right', keyLabel: string, mapping?: ComparisonMapping) {
  const record = row[side];
  if (!record) return row.status === 'uncertain' ? '尚未读到' : '无此' + keyLabel;
  if (!row.different.length && (!mapping || mapping.kind === 'names')) return JSON.stringify(record);
  const convertedKeys = mapping && mapping.kind !== 'names'
    ? mapping.pairs.filter(p => p.conversion && Object.hasOwn(row.key, p.left)).map(p => p.left) : [];
  const names = row.different.length ? [...convertedKeys, ...row.different] : Object.keys(record);
  return names.map(field => fieldLabel(field, mapping) + ' = ' + JSON.stringify(record[field])).join('\n');
}

export function ComparisonRows({ rows, renderStatus, keyLabel = '主键', mapping }: {
  rows: ComparedRow[];
  mapping?: ComparisonMapping;
  keyLabel?: '主键' | '业务键';
  renderStatus?: (row: ComparedRow, index: number) => React.ReactNode;
}) {
  return (
    <table className="cbui-table table-fixed">
      <thead><tr><th className="w-24">结果</th><th className="w-1/5">{keyLabel}</th><th>左方</th><th>右方</th></tr></thead>
      <tbody>
        {rows.map((row, i) => (
          <tr key={JSON.stringify(row.key)}>
            <td>{renderStatus ? renderStatus(row, i) : comparisonLabels[row.status]}</td>
            <td className="font-mono-code break-all">{JSON.stringify(row.key)}</td>
            {(['left','right'] as const).map(side => (
              <td key={side}><pre className="max-h-32 overflow-auto whitespace-pre-wrap break-all font-mono-code">{values(row, side, keyLabel, mapping)}</pre></td>
            ))}
          </tr>
        ))}
        {!rows.length && <tr><td colSpan={4}>已读取的记录中没有符合条件的结果。</td></tr>}
      </tbody>
    </table>
  );
}
