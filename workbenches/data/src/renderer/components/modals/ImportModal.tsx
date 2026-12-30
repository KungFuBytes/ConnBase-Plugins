import React, { useLayoutEffect, useMemo, useRef, useState } from 'react';
import { Upload } from 'lucide-react';
import type { DbType } from '@host/src/shared/types/connection';
import type { CsvTaskInfo, ExcelColumnLink } from '@host/src/shared/types/workspace';
import type { CsvReviewPage, ImportFormat, ImportMapping, ImportMatch, ImportMode, ImportPreview, ImportRequest, ImportReview, ImportSelection, ImportWorkbook } from '@host/src/shared/types/workspace';
import { formatError } from '@host/src/shared/utils/formatters';
import { checkCsvMapping, checkMapping, checkUpdateFields, convertImportValue, importConversions, mapCsvRow, mapImportRow } from '../../../shared/utils/importMapping';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Field, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { ImportReviewPanel } from './ImportReviewPanel';
import { ExcelSheets, excelLocation, validExcelRows, validWorkbook } from './ExcelSheets';
import { CsvReviewPanel, validCsvPage } from './CsvReviewPanel';
import { useCsvImport } from './useCsvImport';

interface ImportModalProps {
  open: boolean;
  readOnly?: boolean;
  connectionId: string;
  dbType: DbType;
  database: string;
  schema?: string;
  tableOrCollection: string;
  onImported: () => void;
  onClose: () => void;
}

function showValue(value: unknown, missing: string) {
  if (value === undefined) return missing;
  if (value === null) return 'NULL';
  return JSON.stringify(value);
}

function proposedValue(value: unknown, field: ImportMapping, mode: ImportMode, matching: boolean) {
  if (field.target === null) return '跳过';
  if (!field.target) return '待选择';
  if (matching && (value == null || (typeof value === 'string' && !value.trim()))) return '缺少匹配键，跳过此行';
  if (mode === 'update' && (value == null || (typeof value === 'string' && !value.trim()))
    && !(value === '' && field.conversion === 'empty-null')) return '保留数据库原值';
  try {
    return showValue(convertImportValue(value, field.conversion), '省略字段');
  } catch {
    return '无法转换';
  }
}

function validate(preview: ImportPreview | undefined, mapping: ImportMapping[], mode: ImportChoice, businessFields?: string[]) {
  if (!preview || preview.script !== undefined) return '';
  try {
    if (!preview.total) return '';
    if (mode === 'stream') {
      if (!preview.sample.length) return '文件没有可导入的内容，请重新选择。';
      const columns = preview.columns ?? [];
      const { keys } = checkCsvMapping(mapping, preview.mapping.map(m => m.source), columns);
      for (const row of preview.sample) mapCsvRow(row, mapping, columns, keys);
      return '';
    }
    checkMapping(mapping, preview.mapping.map(m => m.source), preview.columns);
    if (mode === 'update' || mode === 'stream-review') {
      const { keys } = checkUpdateFields(mapping, preview.columns ?? [], businessFields);
      if (mode === 'stream-review' && mapping.some(m => m.target !== null && keys.includes(m.target)
        && !['text', 'preserve'].includes(m.conversion))) return '匹配键请保留原值或转为文本。';
    }
    else for (const row of preview.sample) mapImportRow(row, mapping, preview.columns);
    return '';
  } catch (err) {
    return formatError(err);
  }
}

function reviewMatches(review: ImportReview, requested: ImportMatch, keys: string[], mapping: ImportMapping[]) {
  if (review.match?.kind !== requested.kind || (requested.kind === 'unique'
    && (review.match.kind !== 'unique' || review.match.index !== requested.index))) return false;
  // Mapping validation already excludes unrelated primary keys. Never offer to edit the match itself.
  const editable = new Set(mapping.flatMap(({ target }) => target && !keys.includes(target) ? [target] : []));
  return review.rows.every(row => row.matchValues && (row.status !== 'changed' ||
    (keys.every(key => Object.hasOwn(row.matchValues, key)) && row.cells.every(cell => editable.has(cell.field)))));
}

export function ImportModal(props: ImportModalProps) {
  if (!props.open) return null;
  const { connectionId, dbType, database, schema, tableOrCollection, readOnly } = props;
  return <ImportDialog key={JSON.stringify([connectionId, dbType, database, schema, tableOrCollection, readOnly])} {...props} />;
}

type ImportChoice = ImportMode | 'stream' | 'stream-review';

function ImportDialog({ connectionId, dbType, database, schema, tableOrCollection, onImported, onClose, readOnly }: ImportModalProps) {
  const pushToast = useAppStore(s => s.pushToast);
  const session = useAppStore(s => s.statuses[connectionId]);
  const connection = useAppStore(s => s.connections.find(c => c.id === connectionId));
  const opened = useRef({ session, revision: connection?.updatedAt });
  const mounted = useRef(false);
  useLayoutEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  const [format, setFormat] = useState<ImportFormat>(isSqlDb(dbType) ? 'csv' : 'json');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [preview, setPreview] = useState<ImportPreview>();
  const [workbook, setWorkbook] = useState<ImportWorkbook>();
  const [filePath, setFilePath] = useState('');
  const [mapping, setMapping] = useState<ImportMapping[]>([]);
  const [match, setMatch] = useState<ImportMatch>({ kind: 'primary' });
  const [choice, setChoice] = useState<ImportChoice>(readOnly ? 'update' : 'append');
  const checkingCsv = choice === 'stream-review';
  const mode = choice === 'stream' ? 'append' : choice === 'stream-review' ? 'update' : choice;
  const streaming = choice === 'stream' || checkingCsv;
  const canCheckCsv = format === 'csv' && session?.status === 'connected'
    && opened.current.session === session && opened.current.revision === connection?.updatedAt
    && connection?.type === dbType && ['mysql', 'postgresql', 'sqlite'].includes(dbType);
  const canStream = canCheckCsv && !readOnly && !connection?.readOnly;
  const streamEnabled = streaming && (checkingCsv ? canCheckCsv : canStream);
  const [csvReview, setCsvReview] = useState<CsvReviewPage>();
  const [savedCsv, setSavedCsv] = useState<CsvTaskInfo>();
  const [forgetCsv, setForgetCsv] = useState(false);
  const [review, setReview] = useState<ImportReview>();
  const writeRestriction = review?.writeRestriction || (readOnly || connection?.readOnly ? '只读连接仅可核对差异或导出报告。' : '');
  const [index, setIndex] = useState(0);
  const uniqueKeys = preview?.uniqueKeys ?? [];
  const businessKey = match.kind === 'unique' ? uniqueKeys.find(key => key.index === match.index) : undefined;
  const matchFields = businessKey?.fields ?? preview?.columns?.filter(c => c.primaryKey).map(c => c.name) ?? [];
  const issue = useMemo(() => match.kind === 'unique' && !businessKey ? '匹配键不可用，请重新选择。'
    : validate(preview, mapping, choice, businessKey?.fields), [preview, mapping, choice, match, businessKey]);
  const csv = useCsvImport({ connectionId, dbType, database, schema, tableOrCollection }, streamEnabled);
  const ready = (!streaming || streamEnabled) && (!preview || (!!preview.total && !issue));
  const sample = preview?.sample[index];

  function clearMapping() {
    setError('');
    setReview(undefined);
    setPreview(undefined);
    setMapping([]);
    setMatch({ kind: 'primary' });
    setIndex(0);
  }

  function clearPreview() {
    if (streaming) csv.discard();
    setSavedCsv(undefined);
    setForgetCsv(false);
    setCsvReview(undefined);
    clearMapping();
    setWorkbook(undefined);
    setFilePath('');
  }

  async function csvTask(action: 'review-task' | 'resume-review' | 'forget-review') {
    if (!checkingCsv || preview || busy || (action !== 'review-task' && !savedCsv)) return;
    setBusy(true);
    setError('');
    setForgetCsv(false);
    try {
      const result = await csv.run(action === 'review-task' ? { action } : { action, revision: savedCsv!.revision });
      if (!mounted.current || !result || result.canceled) return;
      if (!result.success) {
        setSavedCsv(undefined);
        return setError(result.error || '无法读取续做任务。');
      }
      if (action === 'forget-review') {
        setSavedCsv(undefined);
        pushToast({ level: 'success', title: '已移除本机核对任务' });
      } else if (action === 'review-task') {
        setSavedCsv(result.csvTask);
      } else {
        if (!result.preview || !result.resumeMatch || result.preview.total !== savedCsv!.total) {
          clearPreview();
          return setError('任务与文件不一致，请重新核对。');
        }
        setPreview(result.preview);
        setMapping(result.preview.mapping);
        setMatch(result.resumeMatch);
        setFilePath(result.filePath ?? '');
        setIndex(0);
      }
    } catch {
      setError('无法读取本机续做任务，请重新核对。');
    } finally {
      if (mounted.current) setBusy(false);
    }
  }

  function changeField(i: number, patch: Partial<ImportMapping>) {
    setMapping(fields => fields.map((field, j) => i === j ? { ...field, ...patch } : field));
    setError('');
  }

  async function submit(action: ImportRequest['action'], selection?: ImportSelection[], sheets?: string[], columnLinks?: ExcelColumnLink[]) {
    if (busy || !ready) return;
    if (action === 'sheets' ? !workbook || !sheets?.length || preview : action !== 'preview' && !preview) return;
    if (action === 'update' && writeRestriction) return;
    setBusy(true);
    setError('');
    try {
      const base = { connectionId, dbType, database, schema, tableOrCollection, format };
      const res = streaming
        ? await csv.run(preview
          ? checkingCsv ? { action: 'compare', token: preview.token, mapping, match }
            : { action: 'apply', token: preview.token, mapping }
          : checkingCsv ? { action: 'review-preview' } : { action: 'preview' })
        : await getApi().io.importData(action === 'preview'
          ? { ...base, action, mode }
          : action === 'sheets' ? { ...base, format: 'xlsx', action, token: workbook!.token, sheets: sheets!, columnLinks: columnLinks! }
          : action === 'compare' ? { ...base, action, token: preview!.token, mapping, match }
          : action === 'apply' ? { ...base, action, token: preview!.token, mapping }
          : { ...base, action, token: review!.token, selection: selection! });
      if (!mounted.current || !res) return;
      if (res.canceled) {
        if (streaming && preview) {
          clearPreview();
          setError(checkingCsv ? '已取消核对，请重新选择文件。' : '已取消追加。如需导入，请重新选择文件。');
        }
        return;
      }
      if (format !== 'xlsx' && !res.success && res.canRemap && preview) {
        setError(res.error || '请修改字段映射。');
        return;
      }
      if (checkingCsv && preview) {
        const report = res.csvReview;
        if (!res.success || !report || report.token === preview.token ||
          !validCsvPage(report, match, matchFields, mapping, preview.total, 1, 'all')) {
          clearPreview();
          setError(res.error || '核对结果与文件或匹配键不符，请重新选择文件。');
          return;
        }
        setCsvReview(report);
        return;
      }
      if (streaming && preview && (!res.success || res.importedCount !== preview.total)) {
        clearPreview();
        setError(res.error || '无法确认提交结果，请先核对目标表，不要重复提交。');
        return;
      }
      if (streaming && !res.success) {
        setError(res.error || '无法预览 CSV 文件，请重新选择。');
        return;
      }
      if (!res.success) throw new Error(res.error || '导入失败，请重试。');
      if (res.workbook) {
        if (action !== 'preview' || format !== 'xlsx' || res.preview || res.review || !validWorkbook(res.workbook))
          throw Error('工作表清单无效，请重新选择文件。');
        setWorkbook(res.workbook);
        setFilePath(res.filePath ?? '');
        return;
      }
      if (action === 'preview' || action === 'sheets') {
        setSavedCsv(undefined);
        setForgetCsv(false);
        if (!res.preview) throw new Error('未收到文件预览。');
        if (format === 'xlsx' && (res.review || res.preview.token === workbook?.token ||
            (action === 'sheets' && res.filePath !== undefined && res.filePath !== filePath) ||
            !validExcelRows(res.preview, workbook, undefined, sheets, columnLinks))) {
          throw Error('工作表、记录数或源行号与所选范围不符，请重新选择文件。');
        }
        setPreview(res.preview);
        setMapping(checkingCsv ? res.preview.mapping.map(m => m.target === null ? { ...m, target: '' } : m) : res.preview.mapping);
        setIndex(0);
        setFilePath(res.filePath ?? filePath);
        return;
      }
      if (res.review) {
        if ((format === 'xlsx' && (res.preview || res.review.token === (review ?? preview)?.token ||
            !validExcelRows(preview!, workbook, res.review))) || !reviewMatches(res.review, match, matchFields, mapping)) {
          clearPreview();
          setError(format === 'xlsx' ? '核对结果与工作表、源行号或映射不一致，请重新选择文件。'
            : '核对结果与匹配键或字段映射不一致，请重新选择文件。');
          return;
        }
        setReview(res.review);
        return;
      }
      if (res.importedCount === undefined || (format === 'xlsx' && (action !== 'update' || res.importedCount !== selection?.length)))
        throw new Error('未收到执行结果，请重新核对。');
      pushToast({
        level: 'success',
        title: format === 'sql' ? `脚本已执行 · 影响 ${res.importedCount} 行`
          : mode === 'update' ? `已更新 ${res.importedCount} 条记录` : `已导入 ${res.importedCount} 条记录`,
        detail: streaming ? filePath : res.filePath,
      });
      onImported();
      onClose();
    } catch (err) {
      if (streaming || action === 'apply' || format === 'xlsx') clearPreview();
      setError(checkingCsv ? '未能完成核对，请重新选择文件。'
        : streaming ? preview ? '无法确认提交结果，请先核对目标表，不要重复提交。' : '无法预览 CSV 文件，请重新选择。'
        : formatError(err));
    } finally {
      setBusy(false);
    }
  }

  async function exportReview(selection: ImportSelection[]) {
    if (busy || !review) return;
    setBusy(true);
    setError('');
    try {
      const res = await getApi().io.exportData({
        scope: 'review', format: 'xlsx', connectionId, token: review.token, selection,
        tableOrCollection: tableOrCollection + '-差异报告',
      },crypto.randomUUID());
      if (!mounted.current || res.canceled) return;
      if (!res.success) throw new Error(res.error || '导出差异报告失败。');
      pushToast({ level: 'success', title: '已导出差异报告', detail: res.filePath });
    } catch (err) {
      setError(formatError(err));
    } finally {
      setBusy(false);
    }
  }

  const staleExcel = format === 'xlsx' && (session !== opened.current.session || connection?.updatedAt !== opened.current.revision);
  if (staleExcel || (streaming && !streamEnabled)) return (
    <Dialog open title={staleExcel ? '核对已有记录' : checkingCsv ? '大文件核对已有记录' : '大文件严格追加'} onClose={onClose}>
      <DialogBody>
        <Alert tone="warning">连接或配置已变化，请重新打开导入窗口。若已发起写入，请先核对目标表，不要重复提交。</Alert>
      </DialogBody>
      <DialogFooter><Button onClick={onClose}>返回</Button></DialogFooter>
    </Dialog>
  );

  if (csvReview) return (
    <CsvReviewPanel initial={csvReview} matchFields={matchFields} mapping={mapping} csv={csv}
      table={tableOrCollection} file={filePath} readOnly={!!(readOnly || connection?.readOnly)}
      target={[connection?.name, database, schema, tableOrCollection].filter(Boolean).join(' / ')}
      onClose={onClose} onReset={message => { clearPreview(); setError(message); }}
      onUpdated={count => {
        pushToast({ level: 'success', title: '已更新 ' + count + ' 条记录', detail: filePath });
        onImported();
        onClose();
      }}/>
  );

  if (review) return (
    <Dialog open title={`核对已有记录 · ${tableOrCollection}`} description={filePath} width={860}
      onClose={() => { if (!busy) onClose(); }}>
      <ImportReviewPanel review={review} matchFields={matchFields} writeRestriction={writeRestriction} busy={busy} error={error}
        onClose={onClose} onSubmit={submit} onExport={exportReview} onReset={format === 'xlsx' ? clearPreview : undefined} />
    </Dialog>
  );

  if (workbook && !preview) return (
    <Dialog open title={`导入数据 · ${tableOrCollection}`} description={[database, schema].filter(Boolean).join(' / ')}
      width={690} icon={<Upload size={16} />} onClose={() => { if (!busy) onClose(); }}>
      <ExcelSheets book={workbook} file={filePath} busy={busy} cancel={onClose} reset={clearPreview}
        preview={(sheets, links) => submit('sheets', undefined, sheets, links)} />
    </Dialog>
  );

  return (
    <Dialog open title={`导入数据 · ${tableOrCollection}`} description={[database, schema].filter(Boolean).join(' / ')}
      width={preview ? 810 : 520} icon={<Upload size={16} />} onClose={() => { if (!busy) onClose(); }}>
      <DialogBody>
        <div className="cbui-stack text-[13px]">
          {!preview ? (<>
            <Field label="源文件格式" hint={format === 'csv' ? 'UTF-8，逗号分隔。首行为列名，所有字段默认按文本读取。'
              : format === 'xlsx' ? '首行为列名。可合并多张列数相同的工作表，合计最多 10,000 条。公式请粘贴为值，编号请存为文本。'
              : format === 'json' ? 'UTF-8，单个对象或对象数组。长编号和高精度金额请用双引号。' : '仅执行可信来源的 SQL 文件。'}>
              <Select value={format} disabled={busy} onChange={e => {
                setFormat(e.target.value as ImportFormat);
                setSavedCsv(undefined);
                setForgetCsv(false);
                if (e.target.value === 'xlsx') setChoice('update');
                else if (streaming || e.target.value === 'sql') setChoice(readOnly ? 'update' : 'append');
                setError('');
              }}>
                <option value="csv">CSV</option>
                <option value="json">JSON</option>
                {isSqlDb(dbType) && <option value="xlsx">Excel (.xlsx)</option>}
                {isSqlDb(dbType) && !readOnly && <option value="sql">SQL</option>}
              </Select>
            </Field>
            {isSqlDb(dbType) && format !== 'sql' && (
              <Field label="导入方式" hint={mode === 'update' ? '预览后可选择完整主键或可用的唯一索引。空白字段默认保留原值，不新增记录。' : undefined}>
                <Select disabled={busy || format === 'xlsx' || (readOnly && !canCheckCsv)} value={choice}
                  onChange={e => { setChoice(e.target.value as ImportChoice); setSavedCsv(undefined); setForgetCsv(false); setError(''); }}>
                  {!readOnly && <option value="append">追加记录</option>}
                  {canStream && <option value="stream">大文件严格追加</option>}
                  {canCheckCsv && <option value="stream-review">大文件核对已有记录</option>}
                  <option value="update">{readOnly ? '只读核对已有记录' : '核对已有记录，仅更新'}</option>
                </Select>
              </Field>
            )}
            <p className="text-xs text-[var(--cb-secondary)]">
              {checkingCsv ? '可多选 1 至 32 份 CSV，按列名合并查重。列名须一致，顺序不限。文件合计最多 1 GiB、10 万条，每份最多 256 列，每条记录最多 256 KiB。目标表须有主键。'
                : streaming ? '文件最多 1 GiB，最多 256 列，每条记录最多 256 KiB。须显式映射完整主键，主键值不能为空。'
                : format === 'xlsx' ? '文件最多 8 MiB，解压后最多 32 MiB，最多 128 列。'
                : mode === 'update' ? '文件最多 32 MiB，一次最多核对 10,000 条。' : '文件最多 32 MiB。'}
            </p>
          </>) : (
            <>
              <div className="cbui-row">
                <span className="flex-1 min-w-24 truncate" title={filePath}>{filePath}</span>
                <span>{checkingCsv ? '大文件核对 · ' : streaming && '大文件严格追加 · '}{preview.total.toLocaleString()} {format === 'sql' ? '条语句' : '条记录'}</span>
                {workbook && <Button size="sm" disabled={busy} onClick={() => {
                  setWorkbook({ ...workbook, token: preview.token });
                  clearMapping();
                }}>重新选择工作表</Button>}
                <Button size="sm" disabled={busy} onClick={clearPreview}>{format === 'xlsx' ? '重新选择文件' : '重新选择'}</Button>
              </div>
              {checkingCsv && savedCsv && <p className="text-xs">已恢复映射和匹配键。请再次核对差异，已更新到相同值的字段不会再被选中。</p>}
              {checkingCsv && preview.csvFiles && <details open className="text-xs break-all">
                <summary>合并查重 · {preview.csvFiles.length} 份文件</summary>
                <div className="max-h-24 overflow-auto">{preview.csvFiles.map(({name,total}) =>
                  <p key={name}>{name} · {total.toLocaleString()} 条</p>)}</div>
              </details>}
              {preview.selectedSheets && <p className="text-xs break-all">已选工作表 · {preview.selectedSheets.join('、')}</p>}
              {!!preview.columnLinks?.length && <details className="text-xs break-all">
                <summary>已确认的异名列 · {preview.columnLinks.length} 列</summary>
                {preview.columnLinks.map(({sheet,source,header},i)=><p key={i}>「{sheet}」的「{source}」 → 「{header}」</p>)}
              </details>}
              {!preview.total && <Alert>文件没有可导入的内容，请重新选择。</Alert>}
              {mode === 'update' && !!preview.total && (
                <Field label="匹配键" hint={<>
                  <span className="block break-all">匹配列 · {matchFields.join('、') || '表缺少主键'}</span>
                  {businessKey
                    ? '完整映射业务键，只保留原值或转为文本。请明确跳过业务键以外的主键字段。'
                    : preview.uniqueKeyError || (!uniqueKeys.length && '未找到可用的唯一索引。')}
                </>}>
                  <Select title={businessKey?.index} value={match.kind === 'primary' ? 'primary' : 'unique:' + match.index}
                    disabled={busy || !uniqueKeys.length} onChange={event => {
                      const value = event.target.value;
                      setMatch(value === 'primary' ? { kind: 'primary' } : { kind: 'unique', index: value.slice('unique:'.length) });
                      setError('');
                    }}>
                    <option value="primary">完整主键</option>
                    {uniqueKeys.map(key => <option key={key.index} value={'unique:' + key.index}>唯一索引 · {key.index}</option>)}
                  </Select>
                </Field>
              )}
              {preview.script !== undefined && (
                <>
                  <Alert tone="warning">预览最多显示前 2,000 个字符。确认后会执行整个文件，可能改动其他表，部分语句无法回滚。</Alert>
                  <pre className="cbui-code">{preview.script}</pre>
                </>
              )}
              {sample && !(streaming && busy) && (
                <>
                  <div className="cbui-row">
                    <strong>字段映射</strong>
                    <div className="ml-auto max-w-full">
                      <Select size="sm" aria-label="切换预览记录" value={index} disabled={busy} onChange={e => setIndex(Number(e.target.value))}>
                        {preview.sample.map((row, i) => (
                          <option key={row.position} value={i}>{row.source ? excelLocation(row.source)
                            : row.csvSource ? row.csvSource.file + ' · 第 ' + row.csvSource.row + ' 行'
                            : '预览第 ' + row.position + (format === 'json' ? ' 项' : ' 行')}</option>
                        ))}
                      </Select>
                    </div>
                  </div>
                  <div className="overflow-auto max-h-[45vh]">
                    <table className="cbui-table min-w-[660px]">
                      <thead className="sticky top-0">
                        <tr><th>源字段</th><th>原值</th><th>目标字段</th><th>转换</th><th>{mode === 'update' ? '匹配值 / 拟写值' : '拟写值'}</th></tr>
                      </thead>
                      <tbody>
                        {mapping.map((field, i) => {
                          const matching = mode === 'update' && field.target !== null && matchFields.includes(field.target);
                          const value = Object.hasOwn(sample.values, field.source) ? sample.values[field.source] : undefined;
                          const options = preview.columns ?? [{ name: field.source, type: '' }];
                          const target = field.target === null ? 'skip' : String(options.findIndex(c => c.name === field.target));
                          return (
                            <tr key={field.source}>
                              <td className="min-w-20 max-w-32">{field.source}</td>
                              <td className="min-w-24 max-w-44 font-mono whitespace-pre-wrap">{showValue(value, '缺失')}</td>
                              <td className="w-48 min-w-40">
                                <Select size="sm" aria-label={`${field.source} 的目标字段`} disabled={busy}
                                  value={target} onChange={e => changeField(i, { target: e.target.value === 'skip' ? null : options[Number(e.target.value)].name })}>
                                  <option value="-1" disabled>请选择</option>
                                  <option value="skip">跳过字段</option>
                                  {options.map((c, j) => <option key={c.name} value={j}>{c.name} {c.type}
                                    {choice !== 'append' && 'primaryKey' in c && c.primaryKey ? ' · 主键' : ''}
                                    {businessKey?.fields.includes(c.name) ? ' · 业务键' : ''}
                                  </option>)}
                                </Select>
                              </td>
                              <td className="w-40 min-w-36">
                                <Select size="sm" aria-label={`${field.source} 的转换方式`} disabled={busy || field.target === null}
                                  value={field.conversion} onChange={e => changeField(i, { conversion: e.target.value as ImportMapping['conversion'] })}>
                                  {Object.entries(importConversions).map(([k, label]) => streaming && k === 'empty-default'
                                    ? null : <option key={k} value={k}
                                      disabled={(checkingCsv || !!businessKey) && matching && k !== 'preserve' && k !== 'text'}>{label}</option>)}
                                </Select>
                              </td>
                              <td className="min-w-24 max-w-44 font-mono whitespace-pre-wrap">{proposedValue(value, field, mode, matching)}</td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                  <p className="text-xs text-[var(--cb-secondary)]">
                    预览前 {preview.sample.length} 条记录。{choice === 'stream'
                      ? '必须映射完整主键，主键值不能为空。每行写入相同的目标列。'
                      : mode === 'update'
                      ? '下一步只读取匹配的记录。空白字段默认保留原值。'
                      : isSqlDb(dbType)
                      ? '省略的字段使用数据库默认值，目标列类型可能改变实际存储值。'
                      : '文档逐条写入。发生错误时已写入的文档会保留。'}
                  </p>
                </>
              )}
            </>
          )}
          {checkingCsv && !preview && savedCsv && <div className="space-y-2 break-all">
            <p>本机任务 · {new Date(savedCsv.updatedAt).toLocaleString()} · {savedCsv.fileCount} 份 CSV · {savedCsv.total.toLocaleString()} 条</p>
            <p>请重新选择全部原文件。按内容核验后恢复字段映射和匹配键，重新计算差异。</p>
            <div className="cbui-row">
              {forgetCsv ? <>
                <Button size="sm" disabled={busy} onClick={() => setForgetCsv(false)}>保留任务</Button>
                <Button size="sm" disabled={busy} onClick={() => csvTask('forget-review')}>确认移除本机任务</Button>
              </> : <>
                <Button size="sm" disabled={busy} onClick={() => csvTask('resume-review')}>重选原文件并恢复映射</Button>
                <Button size="sm" disabled={busy} onClick={() => setForgetCsv(true)}>移除任务</Button>
              </>}
            </div>
          </div>}
          {checkingCsv && <Alert>
            按完整主键或业务唯一键逐批核对。匹配键只保留原值或转为文本，所有文件中重复的匹配键全部排除。
            {readOnly || connection?.readOnly ? '只读连接仅可查看差异。' : '只更新已勾选的差异字段，不新增或删除记录。'}
          </Alert>}
          {choice === 'stream' && <Alert tone="warning">
            先全量校验，再在一个事务中追加所有记录。遇到主键冲突或写入失败时回滚。提交结果未知时，请先核对目标表，不要重复提交。
          </Alert>}
          {(issue || error) && <Alert tone="danger">{issue || error}</Alert>}
        </div>
      </DialogBody>
      <DialogFooter>
        {streaming && busy ? <>
          <span role="status" aria-label="导入进度" className="flex-1 min-w-0 text-xs">{csv.progress}</span>
          <Button onClick={csv.stop} disabled={csv.stopping || csv.committing}>停止导入</Button>
        </> : <>
          {checkingCsv && !preview && !savedCsv &&
            <Button onClick={() => csvTask('review-task')} disabled={busy}>继续上次核对</Button>}
          <Button onClick={onClose} disabled={busy}>取消</Button>
          <Button variant="primary" busy={busy} disabled={!ready}
            onClick={() => submit(!preview ? 'preview' : mode === 'update' ? 'compare' : 'apply')}>
            {!preview ? '选择文件并预览' : choice === 'stream' ? '确认校验并追加'
              : mode === 'update' ? '核对差异' : format === 'sql' ? '执行整个脚本' : `确认导入 ${preview.total} 条`}
          </Button>
        </>}
      </DialogFooter>
    </Dialog>
  );
}
