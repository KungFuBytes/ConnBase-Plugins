import type { ApplyMutationsRequest, ColumnMeta, RowMutation } from '@host/src/shared/types/database';
import type { NexusApi } from '@host/src/shared/types/ipc';

export const batchLimit = 500;
const byteLimit = 4 * 1024 * 1024;
type Sql = Pick<NexusApi['sql'], 'getTableData' | 'applyMutations'>;
type Update = Extract<RowMutation, { type: 'update' }>;
type Value = string | number | boolean | null;
export type BatchTarget = Omit<ApplyMutationsRequest, 'mutations'>;
export const batchModes = {
  text: '文本', integer: '整数', true: '布尔值 true', false: '布尔值 false', empty: '空字符串', null: 'NULL',
} as const;
export type BatchMode = keyof typeof batchModes;

interface BatchInput {
  target: BatchTarget;
  columns: ColumnMeta[];
  where: string;
  total: number;
  field: string;
  value: Value;
}

export function batchValue(mode: BatchMode, raw: string): Value {
  switch (mode) {
    case 'null': return null;
    case 'empty': return '';
    case 'true': return true;
    case 'false': return false;
    case 'integer':
      if (!/^(?:0|-?[1-9]\d*)$/.test(raw) || !Number.isSafeInteger(Number(raw)))
        throw new Error('请输入安全整数。带前导零或超出安全范围的编号请使用文本。');
      return Number(raw);
    case 'text':
      if (!raw || raw.includes('\0')) throw new Error('请输入有效文本。清空时请选择「空字符串」。');
      return raw;
    default: throw new Error('请选择新值类型。');
  }
}

export function scopeIssue(total: number) {
  if (!Number.isSafeInteger(total) || total < 1) return '没有可核对的匹配行，请调整筛选。';
  if (total > batchLimit) return '匹配 ' + total + ' 行，超过单次上限 ' + batchLimit + ' 行，请缩小筛选范围。';
}

function scalar(value: unknown): value is Exclude<Value, null> {
  return typeof value === 'boolean' || (typeof value === 'string' && !value.includes('\0')) ||
    (typeof value === 'number' && Number.isFinite(value) && (!Number.isInteger(value) || Number.isSafeInteger(value)));
}

const signature = (columns: ColumnMeta[]) =>
  JSON.stringify(columns.map(c => [c.name, c.type, c.primaryKey, c.nullable, !!c.autoIncrement]));

export async function previewBatch(sql: Sql, input: BatchInput) {
  const { target, columns, where, total, field, value } = input;
  const issue = scopeIssue(total);
  if (issue) throw new Error(issue);
  if (!where.trim()) throw new Error('请先应用筛选条件。');
  const column = columns.find(c => c.name === field);
  const keys = columns.filter(c => c.primaryKey).map(c => c.name);
  if (!column || column.primaryKey || column.autoIncrement || !keys.length ||
      new Set(columns.map(c => c.name)).size !== columns.length) throw new Error('请选择可修改的非主键列。');
  if (value === null ? !column.nullable : !scalar(value)) throw new Error('新值无效或此列不可设为 NULL。');

  // One bounded grid read. An extra row catches growth between the driver's count and page queries.
  const page = await sql.getTableData({ ...target, page: 1, pageSize: batchLimit + 1, whereClause: where });
  if (page.mutationReadOnlyReason) throw new Error(page.mutationReadOnlyReason);
  if (page.page !== 1 || page.pageSize !== batchLimit + 1 || page.totalRows !== total || page.rows.length !== total ||
      signature(columns) !== signature(page.columns)) throw new Error('匹配行数或表结构已变化，请刷新源表后再核对。');
  const seen = new Set<string>();
  const encoder = new TextEncoder();
  const entries: string[] = [];
  const mutations: Update[] = [];
  let bytes = 0;
  for (const row of page.rows) {
    const ids = keys.map(k => Object.hasOwn(row, k) ? row[k] : undefined);
    if (!ids.every(v => scalar(v) && String(v).trim())) throw new Error('主键原值不完整或不可靠。');
    const id = JSON.stringify(ids.map(String));
    if (seen.has(id)) throw new Error('匹配结果含重复主键，请检查数据。');
    seen.add(id);
    const old = Object.hasOwn(row, field) ? row[field] : undefined;
    if (old !== null && !scalar(old)) throw new Error('当前列存在不支持精确核对的原值。');
    const entry = JSON.stringify([ids,old]);
    entries.push(entry);
    const change: Update = {
      type: 'update', primaryKeys: Object.fromEntries(keys.map((k,i) => [k,ids[i]])),
      originalValues: { [field]: old }, changes: { [field]: value },
    };
    if (old !== value) mutations.push(change);
    bytes += encoder.encode(entry).length + encoder.encode(JSON.stringify(change)).length;
    if (bytes > byteLimit) throw new Error('本次核对内容超过 4 MiB，请缩小筛选范围。');
  }
  return { input, mutations, entries: entries.sort() };
}

export type BatchPreview = Awaited<ReturnType<typeof previewBatch>>;

export async function submitBatch(sql: Sql, plan: BatchPreview, current: () => boolean) {
  if (!plan.mutations.length || !current()) throw new Error('预览已失效，请重新核对。');
  const review = await previewBatch(sql, plan.input);
  if (!current() || review.entries.length !== plan.entries.length ||
      review.entries.some((entry, i) => entry !== plan.entries[i]))
    throw new Error('连接、匹配主键或原值已变化，请重新预览。');
  // Submit the fixed, reviewed set only. The driver rechecks every original value in the transaction.
  const result = await sql.applyMutations({ ...plan.input.target, mutations: plan.mutations });
  if (!result.success) throw new Error(result.error || '提交未确认，请核对数据库记录。');
  if (result.affectedRows !== plan.mutations.length) throw new Error('影响行数与预览不符，请检查数据库后再操作。');
  return result.affectedRows;
}
