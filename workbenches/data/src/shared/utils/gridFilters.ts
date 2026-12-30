import { assertReadOnlySql } from '@host/sdk/readOnlySql';
import type { ColumnMeta } from '@host/src/shared/types/database';
import { quoteIdent, type SqlDialect } from '@host/src/shared/utils/sqlUtils';

export const filterOperators = ['=', '<>', '>', '>=', '<', '<=', 'LIKE', 'IS NULL', 'IS NOT NULL'] as const;
export type FilterOperator = typeof filterOperators[number];
export interface ColumnFilter {
  column: string;
  operator: FilterOperator;
  value: string;
}
export interface FilterGroup {
  join: 'AND' | 'OR';
  rules: ColumnFilter[];
}

export function assertGridFilter(whereClause: string, dialect: SqlDialect) {
  if (typeof whereClause !== 'string' || !whereClause.trim() || /;|--|#|\/\*/.test(whereClause)) {
    throw new Error('筛选条件不能为空或包含分号、注释。');
  }
  try {
    assertReadOnlySql(`SELECT 1 WHERE ${whereClause}`, dialect);
  } catch {
    throw new Error('无法确认筛选条件为只读表达式，请检查引号、括号和关键字。');
  }
}

export function buildGridFilter(group: FilterGroup, columns: ColumnMeta[], dialect: SqlDialect): string {
  if (!['AND', 'OR'].includes(group.join) || !group.rules.length) throw new Error('请指定筛选条件。');
  const expressions = group.rules.map(({ column, operator, value }) => {
    if (!columns.some(c => c.name === column) || !filterOperators.includes(operator)) {
      throw new Error('筛选字段或运算符无效。');
    }
    const name = quoteIdent(column, dialect);
    if (operator === 'IS NULL' || operator === 'IS NOT NULL') return `${name} ${operator}`;
    // Doubling quotes works in both MySQL string modes. Reject ambiguous backslash escapes.
    if (typeof value !== 'string' || /[\\\0]/.test(value)) throw new Error('筛选值不能包含反斜杠或空字符。');
    const literal = `'${value.replace(/'/g, "''")}'`;
    return `${name} ${operator} ${dialect === 'mssql' ? 'N' : ''}${literal}`;
  });
  const sql = expressions.join(` ${group.join} `);
  assertGridFilter(sql, dialect);
  return sql;
}
