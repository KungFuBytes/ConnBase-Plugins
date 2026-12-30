import { useLayoutEffect, useRef, useState, type ReactNode, type RefObject } from 'react';
import { ArrowLeft, Search } from 'lucide-react';
import type { CatalogRequest, SqlCatalogItem } from '@host/src/shared/types/catalog';
import type { ActiveConnectionState, ConnectionConfig } from '@host/src/shared/types/connection';
import { Alert, Button, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { OBJECT_BATCH, objectId, type CatalogEntry } from './sqlObjects';

type Operation<T = CatalogRequest> = T extends { action: 'cancel'|'references'|'routines' } ? never : Omit<T, 'requestId' | 'connectionId'>;
type SearchRequest = Extract<Operation, {action:'search'}>;
type Task = { requestId: string; req: Operation; open: boolean };
type Feedback = { text: string; retry: () => void; canceled?: boolean };
interface Props {
  connection: ConnectionConfig;
  session: ActiveConnectionState;
  input: RefObject<HTMLInputElement | null>;
  initialQuery: string;
  back?: () => void;
  openTable: (entry: CatalogEntry) => void;
  details: (entry: CatalogEntry, inspect: (entry: CatalogEntry) => void, refresh: () => void) => ReactNode;
}

export const supportsOnlineSearch = (dialect: string) => ['mysql','postgresql','sqlite'].includes(dialect);
const maxOffset = 1_000_000;
const phases = { databases: '正在读取数据库…', schemas: '正在读取 Schema…', search: '正在查找…', resolve: '正在核对对象…' };
const name = (value: unknown) => typeof value === 'string' && !!value;
const label = (t: SqlCatalogItem) => [t.database,t.schema,t.name].filter(Boolean).join(' / ');

function validItems(req: SearchRequest, items: SqlCatalogItem[], postgres: boolean) {
  const found = new Set<string>();
  return items.length <= req.limit && items.every(t => {
    const key = JSON.stringify([t.schema,t.name,t.type,t.column]);
    if (found.has(key)) return false;
    found.add(key);
    return t.database === req.database && name(t.name) && (postgres ? name(t.schema) : t.schema === undefined) &&
      (!req.schema || req.schema === t.schema) && (t.type === 'table' || t.type === 'view') &&
      (req.type === 'any' || t.type === req.type) && (req.field === 'name' ? t.column === undefined : name(t.column));
  });
}

export function OnlineObjectSearch({connection,session,input,initialQuery,back,openTable,details}: Props) {
  const connectionId = connection.id;
  const postgres = connection.type === 'postgresql';
  const [tree] = useState(() => useAppStore.getState().sqlTrees[connectionId]);
  const [databases,setDatabases] = useState<string[]>();
  const [schemas,setSchemas] = useState<string[]>();
  const [database,setDatabase] = useState('');
  const [schema,setSchema] = useState('');
  const [type,setType] = useState<SearchRequest['type']>('any');
  const [field,setField] = useState<SearchRequest['field']>('name');
  const [query,setQuery] = useState(initialQuery);
  const [page,setPage] = useState<{items:SqlCatalogItem[]; hasMore:boolean; offset:number}>();
  const [detail,setDetail] = useState<{entry:CatalogEntry; key:string}>();
  const [busy,setBusy] = useState<Operation['action']>();
  const [feedback,setFeedback] = useState<Feedback>();
  const active = useRef<Task | undefined>(undefined);
  const mounted = useRef(false);
  const heading = useRef<HTMLElement>(null);
  const current = () => {
    const state = useAppStore.getState();
    const config = state.connections.find(c => c.id === connectionId);
    return mounted.current && config?.type === connection.type && config.updatedAt === connection.updatedAt &&
      state.statuses[connectionId] === session && session.status === 'connected' &&
      state.sqlTrees[connectionId] === tree && !state.loadingSchemas[connectionId];
  };

  function cancel(notify = false) {
    const task = active.current;
    if (!task) return;
    active.current = undefined;
    void getApi().sql.catalog({action:'cancel',connectionId,requestId:task.requestId}).catch(() => {});
    if (!mounted.current) return;
    setBusy(undefined);
    if (notify) setFeedback({text:'已取消查找。',canceled:true,retry:()=>void run(task.req,task.open)});
  }

  function reset() {
    if (busy === 'search' || busy === 'resolve') cancel();
    if (databases && (!postgres || !database || schemas)) setFeedback(undefined);
    setPage(undefined);
  }

  function chooseDatabase(value: string) {
    cancel();
    reset();
    setFeedback(undefined);
    setDatabase(value);
    setSchemas(undefined);
    setSchema('');
    if (postgres && value) void run({action:'schemas',database:value});
  }

  async function run(req: Operation, open = false) {
    if (!current() || active.current) return;
    const task = {requestId:crypto.randomUUID(),req,open};
    active.current = task;
    setFeedback(undefined);
    setBusy(req.action);
    if (req.action === 'search') setPage(undefined);
    const retry = () => void run(req,open);
    try {
      const result = await getApi().sql.catalog({...req,connectionId,requestId:task.requestId});
      if (active.current !== task || !current()) return;
      if (result.kind === 'error') return setFeedback({text:result.message,retry});
      if (result.kind === 'canceled') return setFeedback({text:'已取消查找。',canceled:true,retry});
      if (req.action === 'databases' || req.action === 'schemas') {
        if (result.kind !== 'names' || !result.names.every(name) || new Set(result.names).size !== result.names.length)
          return setFeedback({text:'目录名称重复或不完整，请重新读取。',retry});
        const names = result.names;
        if (req.action === 'schemas') return setSchemas(names);
        setDatabases(names);
        const selected = names.length === 1 ? names[0] : names.find(n => n === connection.database);
        if (selected) {
          active.current = undefined;
          setBusy(undefined);
          chooseDatabase(selected);
        }
        return;
      }
      if (result.kind !== 'objects' || !Array.isArray(result.items) || typeof result.hasMore !== 'boolean')
        return setFeedback({text:'查找结果不完整，请重新查找。',retry});
      const {items,hasMore} = result;
      if (req.action === 'search') {
        if (!validItems(req,items,postgres) || (hasMore && items.length !== req.limit))
          return setFeedback({text:'结果与查找范围不符，请重新查找。',retry});
        return setPage({items,hasMore,offset:req.offset});
      }
      const item = items[0];
      if (hasMore || items.length !== 1 || item.database !== req.database || item.schema !== req.schema ||
          item.type !== req.type || item.name !== req.name || item.column !== undefined) {
        return setFeedback({text:'对象已变化或无法唯一确认，请重新查找。',retry});
      }
      const {database,schema,type,name:objectName} = item;
      const entry = {database,schema,type,name:objectName,id:objectId(database,schema,objectName,type),label:label(item)};
      if (open) openTable(entry);
      else setDetail({entry,key:task.requestId});
    } catch {
      if (active.current === task && current()) setFeedback({text:'未能读取在线目录，请核对连接、权限和连接器版本。',retry});
    } finally {
      if (active.current === task) {
        active.current = undefined;
        if (mounted.current) setBusy(undefined);
      }
    }
  }

  useLayoutEffect(() => {
    mounted.current = true;
    let disposed = false;
    queueMicrotask(() => { if (!disposed) void run({action:'databases'}); });
    return () => {
      disposed = true;
      mounted.current = false;
      cancel();
    };
  }, []);
  useLayoutEffect(() => {
    if (detail) heading.current?.focus();
    else input.current?.focus();
  }, [detail,input]);

  const issue = query.length > 128 ? '查找内容最多 128 个字符。' :
    /[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069\ud800-\udfff]/u.test(query) ? '请移除控制字符或无效文字。' :
    field === 'column' && !query.trim() ? '按列名查找时请输入内容。' : '';
  const ready = !issue && !!database && (!postgres || !!schemas) && !busy;
  function search(offset: number) {
    if (ready && offset >= 0 && offset <= maxOffset)
      void run({action:'search',database,...(schema ? {schema} : {}),type,field,query,offset,limit:OBJECT_BATCH});
  }
  function resolve({database,schema,type,name}: SqlCatalogItem, open = false) {
    void run({action:'resolve',database,...(schema ? {schema} : {}),type,name},open);
  }
  const feedbackArea = <>
    {busy && <div className="cb-objects-actions">
      <span role="status">{phases[busy]}</span>
      <Button size="sm" onClick={()=>cancel(true)}>取消查找</Button>
    </div>}
    {feedback && <Alert tone={feedback.canceled?'info':'danger'} className="cb-objects-actions">
      <span>{feedback.text}</span><Button size="sm" onClick={feedback.retry}>重试</Button>
    </Alert>}
  </>;
  if (detail) {
    const {entry} = detail;
    return <>
      <div className="cb-objects-actions">
        <Button size="sm" onClick={()=>{cancel();setFeedback(undefined);setDetail(undefined);}}>
          <ArrowLeft size={14}/>返回查找结果
        </Button>
        <b ref={heading} tabIndex={-1}>{entry.label}</b>
        <Button size="sm" variant="primary" disabled={!!busy} onClick={()=>resolve(entry,true)}>
          打开{entry.type==='table'?'表':'视图'}
        </Button>
      </div>
      {feedbackArea}
      <div className="cb-objects" key={detail.key}>{details(entry,resolve,()=>resolve(entry))}</div>
    </>;
  }

  const pendingNames = busy === 'databases' || busy === 'schemas';
  return <>
    <div className="cb-objects-actions">
      <b>在线查找</b>
      {back && <Button size="sm" onClick={back}>返回本地目录</Button>}
    </div>
    <div className="cb-objects-filters cb-online-scope">
      <Field label="数据库 *">
        <Select value={database} disabled={!databases?.length} onChange={e=>chooseDatabase(e.target.value)}>
          <option value="">请选择</option>
          {databases?.map(n=><option key={n} value={n}>{n}</option>)}
        </Select>
      </Field>
      {postgres && <Field label="Schema">
        <Select value={schema} disabled={!schemas?.length} onChange={e=>{reset();setSchema(e.target.value);}}>
          <option value="">全部 Schema</option>
          {schemas?.map(n=><option key={n} value={n}>{n}</option>)}
        </Select>
      </Field>}
      <Field label="对象类型">
        <Select value={type} onChange={e=>{reset();setType(e.target.value as SearchRequest['type']);}}>
          <option value="any">表和视图</option><option value="table">表</option><option value="view">视图</option>
        </Select>
      </Field>
      <Field label="查找范围">
        <Select value={field} onChange={e=>{reset();setField(e.target.value as SearchRequest['field']);}}>
          <option value="name">对象名</option><option value="column">列名</option>
        </Select>
      </Field>
    </div>
    <div className="cb-online-query">
      <Field label={field==='column'?'查找内容 *':'查找内容'} error={issue}
        hint={'按字面子串匹配，% 和 _ 作为普通字符。最多 128 个字符。' + (field==='column'?'列名必填。':'留空列出范围内的对象。')}>
        <Input type="search" aria-label="查找内容" ref={input} value={query} required={field==='column'}
          onKeyDown={e=>{if(e.key==='Enter' && !e.nativeEvent.isComposing) search(0);}}
          onChange={e=>{reset();setQuery(e.target.value);}}/>
      </Field>
      <Button variant="primary" disabled={!ready} onClick={()=>search(0)}><Search size={14}/>查找</Button>
    </div>
    {feedbackArea}
    {!feedback && !pendingNames && !database && (databases?.length ? <p>请先选择数据库。</p> :
      <div className="cb-objects-actions"><span>当前账号未返回可见数据库。</span>
        <Button size="sm" onClick={()=>void run({action:'databases'})}>重新读取数据库</Button>
      </div>)}
    {page && <>
      <div className="cb-objects-actions">
        <span role="status">{page.items.length ? (page.offset+1)+'–'+(page.offset+page.items.length)+' 条' :
          '当前账号可见范围内没有匹配结果。'}</span>
        <Button size="sm" disabled={!!busy || !page.offset} onClick={()=>search(page.offset-OBJECT_BATCH)}>上一页</Button>
        <Button size="sm" disabled={!!busy || !page.hasMore || page.offset>=maxOffset}
          onClick={()=>search(page.offset+OBJECT_BATCH)}>下一页</Button>
      </div>
      {page.offset>=maxOffset && page.hasMore && <small>已达翻页上限，请缩小查找范围。</small>}
      {!!page.items.length && <div className="cb-objects-grid cb-online-results">
        <table className="cbui-table" aria-label="在线查找结果">
          <thead><tr><th>数据库 / Schema / 对象</th><th>类型</th>{field==='column'&&<th>命中列</th>}<th>操作</th></tr></thead>
          <tbody>{page.items.map(t=><tr key={JSON.stringify([t.database,t.schema,t.type,t.name,t.column])}>
            <td>{label(t)}</td><td>{t.type==='table'?'表':'视图'}</td>{field==='column'&&<td>{t.column}</td>}
            <td>
              <Button size="sm" variant="ghost" disabled={!!busy} onClick={()=>resolve(t)}>详情</Button>
              <Button size="sm" disabled={!!busy} onClick={()=>resolve(t,true)}>打开</Button>
            </td>
          </tr>)}</tbody>
        </table>
      </div>}
    </>}
  </>;
}
