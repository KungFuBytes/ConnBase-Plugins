import { useEffect, useMemo, useReducer, useRef, useState } from 'react';
import { ArrowLeft, Pin, PinOff, Search } from 'lucide-react';
import type { ActiveConnectionState, ConnectionConfig } from '@host/src/shared/types/connection';
import type { DatabaseTree, TableStructure } from '@host/src/shared/types/database';
import { sqlObjectKey, uniqueObject, type LocalObjectPin, type ObjectPinAction } from '@host/src/shared/types/objectPins';
import { formatError } from '@host/src/shared/utils/formatters';
import { isSqlDb, type SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { Alert, Button, Dialog, DialogBody, Field, Input, Select } from '@host/src/renderer/design-system/index';
import { getApi } from '@host/src/renderer/services/api';
import { useAppStore } from '@host/src/renderer/store/useAppStore';
import { OnlineObjectSearch, supportsOnlineSearch } from './OnlineObjectSearch';
import { ObjectReferences } from './ObjectReferences';
import { catalogFor, crossDatabaseKeys, filterObjects, incomingFrom, OBJECT_BATCH, printableDdl,
  readIncoming, resolveForeignKey, validateStructure, type CatalogEntry, type Incoming,
  type ObjectCatalog } from './sqlObjects';
import './objectBrowser.css';

// Quick pins are deliberately separate from explicitly saved workspace pins.
const pinsBySession = new WeakMap<ActiveConnectionState, Map<string,Set<string>>>();
export function useObjectCatalog(connection: ConnectionConfig, tree?: DatabaseTree) {
  const connectionId = connection.id;
  const session = useAppStore(s=>s.statuses[connectionId]);
  const directory = useMemo(()=>catalogFor(tree),[tree]);
  const [revision, redraw] = useReducer(n=>n+1,0);
  const pins = useMemo(()=>pinsBySession.get(session)?.get(connectionId) ?? new Set<string>(),[session,connectionId,revision]);
  function changePins(items:CatalogEntry[],pin:boolean) {
    if (session?.status !== 'connected' || session !== useAppStore.getState().statuses[connectionId]) return;
    if (items.some(item=>!directory.byId.has(item.id)))return;
    const sets = pinsBySession.get(session) ?? new Map<string,Set<string>>();
    const next = new Set(sets.get(connectionId));
    for (const item of items) {
      if (pin) next.add(item.id);
      else next.delete(item.id);
    }
    sets.set(connectionId,next);
    pinsBySession.set(session,sets);
    redraw();
  }
  function toggle(item: CatalogEntry) { changePins([item],!pins.has(item.id)); }
  const local = useLocalPins(connection,session,tree,directory);
  return {directory,pins,toggle,changePins,session,local};
}

function useLocalPins(connection: ConnectionConfig, session: ActiveConnectionState | undefined,
  tree: DatabaseTree | undefined, directory: ObjectCatalog) {
  const {id:connectionId, updatedAt:connectionRevision} = connection;
  const target = useMemo(() => ({connectionId,connectionRevision,session,tree}),[connectionId,connectionRevision,session,tree]);
  const [loaded,setLoaded] = useState<{target: typeof target; pins: LocalObjectPin[]}>();
  const [error,setError] = useState('');
  const [busy,setBusy] = useState(false);
  const sequence = useRef(0);
  const current = () => {
    const state = useAppStore.getState();
    return session === state.statuses[connectionId] && tree === state.sqlTrees[connectionId] &&
      state.connections.find(c=>c.id===connectionId)?.updatedAt === connectionRevision;
  };
  const pins = loaded?.target === target ? loaded.pins : [];
  const byObject = useMemo(()=>new Map(pins.flatMap(pin=>pin.object ? [[sqlObjectKey(pin.object),pin.id] as const] : [])),[pins]);
  function resolve(pin: LocalObjectPin) {
    if (!pin.object || !tree || !uniqueObject(tree,pin.object)) return;
    return directory.byId.get(sqlObjectKey(pin.object));
  }
  async function apply(action: ObjectPinAction, open?: (item: CatalogEntry)=>void) {
    if (!current() || session?.status !== 'connected' || !session.connectedAt || !isSqlDb(connection.type)) return;
    const call = ++sequence.current;
    setError(''); setBusy(true);
    try {
      const result = await getApi().sql.objectPins({connectionId,connectionRevision,connectedAt:session.connectedAt,action});
      if (call !== sequence.current || !current()) return;
      setLoaded({target,pins:result});
      if (action.kind === 'open' && open) {
        const found = result.find(p=>p.id===action.id);
        const entry = found && resolve(found);
        if (!entry || byObject.get(entry.id)!==action.id) throw Error();
        open(entry);
      }
    } catch {
      if (call === sequence.current && current()) setError(action.kind === 'list'
        ? '无法读取本机固定项，请重新加载。' : '操作未完成，请刷新目录，核对连接、对象唯一性和本机存储。');
    } finally {
      if (call === sequence.current) setBusy(false);
    }
  }
  useEffect(()=>{
    setLoaded(undefined);
    setBusy(false);
    setError('');
    void apply({kind:'list'});
    return ()=>{ ++sequence.current; };
  },[target]);
  return { pins, byObject, resolve, apply, error, busy, ready: loaded?.target === target };
}

type BrowserProps = ReturnType<typeof useObjectCatalog> & {
  connection: ConnectionConfig;
  openTable: (item: CatalogEntry, fresh?: boolean) => void;
  initial: {item?: CatalogEntry; query?: string; pinned?: boolean; saved?: boolean; online?: boolean};
  close: () => void;
};

export function ObjectBrowser({directory,pins,toggle,changePins,session,connection,initial,openTable,close,local}: BrowserProps) {
  const [trail,setTrail] = useState<CatalogEntry[]>(initial.item ? [initial.item] : []);
  const [query,setQuery] = useState(initial.query || '');
  const [schema,setSchema] = useState('');
  const [database,setDatabase] = useState('');
  const [type,setType] = useState('');
  const [onlyPinned,setOnlyPinned] = useState(Boolean(initial.pinned));
  const [manage,setManage] = useState(Boolean(initial.saved));
  const [online,setOnline] = useState(Boolean(initial.online));
  const [bulk,setBulk] = useState(false);
  const [selected,setSelected] = useState(new Set<string>());
  const [notice,setNotice] = useState('');
  const mounted = useRef(false);
  useEffect(()=>{ mounted.current=true; return ()=>{mounted.current=false;}; },[]);
  const [offset,setOffset] = useState(0);
  const input = useRef<HTMLInputElement>(null);
  const item = trail.at(-1);
  const databases = useMemo(()=>[...new Set(directory.items.map(t=>t.database))],[directory]);
  const schemas = useMemo(()=>[...new Set(directory.items.filter(t=>!database || t.database===database)
    .flatMap(t=>t.schema ? [t.schema] : []))],[directory,database]);
  const results = useMemo(()=>filterObjects(directory.items,{query,schema,database,type,pinned:onlyPinned?pins:undefined}),
    [query,schema,database,type,onlyPinned,pins,directory]);
  const page = offset < results.length ? offset : 0;
  const limit = Math.min(page+OBJECT_BATCH,results.length);
  const visible = results.slice(page,limit);
  const chosen = [...selected].map(key=>directory.byId.get(key)!);
  const checked = visible.filter(t=>selected.has(t.id)).length;
  const all = !!visible.length && checked===visible.length;
  function choose(items:CatalogEntry[],add:boolean) {
    const next=new Set(selected);
    for(const item of items) {
      if(add)next.add(item.id);
      else next.delete(item.id);
    }
    if(next.size<=100){setSelected(next);setNotice('')}
  }
  async function copyList() {
    const labels=chosen.map(t=>t.label);
    try {
      await navigator.clipboard.writeText(labels.join('\n'));
      if(mounted.current)setNotice('已复制 '+labels.length+' 个完整名称。');
    } catch {if(mounted.current)setNotice('复制失败，请检查剪贴板权限。')}
  }
  const inspect = (target: CatalogEntry) => setTrail(old=>[...old.slice(-15),target]);
  const current = useRef({session,directory});
  useEffect(()=>{
    if (current.current.session !== session || current.current.directory !== directory) close();
  },[session,directory,close]);
  if (!isSqlDb(connection.type) || session?.status !== 'connected' || current.current.session !== session ||
    current.current.directory !== directory) return null;
  function pinButton(entry: CatalogEntry) {
    const pinned = pins.has(entry.id);
    const name = pinned ? '取消固定' : '固定';
    const saved = local.byObject.get(entry.id);
    const localName = saved ? '移除本机固定' : '保存到本机';
    const { database,schema,name:objectName,type } = entry;
    return <><Button size="sm" variant="ghost" aria-label={name+' '+entry.label}
      title={name+' · 仅当前连接会话'} onClick={()=>toggle(entry)}>
      {pinned ? <PinOff size={14}/> : <Pin size={14}/>}{name}
    </Button><Button size="sm" variant="ghost" aria-label={localName+' '+entry.label} disabled={local.busy || !local.ready}
      onClick={()=>void local.apply(saved ? {kind:'remove',id:saved} :
        {kind:'save',object:{database,schema,name:objectName,type}})}>{localName}</Button></>;
  }
  return <Dialog open width={920} title={'对象浏览器 · '+connection.name} initialFocusRef={input} onClose={close}
    description={online?'在线查找仅覆盖当前账号可见的对象，每页 25 条。':
      '「固定」仅保留到断开或锁屏。「保存到本机」将对象名称和位置写入加密工作区，重连后可用。'}>
    <DialogBody>
      <div className="cb-objects">
        {!online && directory.unknown>0 && <Alert tone="warning">{directory.unknown} 处目录为空、重复或与 Schema 不一致，范围未知。</Alert>}
        {local.error && <Alert tone="warning">{local.error}
          <Button size="sm" disabled={local.busy} onClick={()=>void local.apply({kind:'list'})}>重新加载固定项</Button>
        </Alert>}
        {online ? <OnlineObjectSearch connection={connection} session={session} initialQuery={query} input={input}
          back={directory.items.length ? ()=>setOnline(false) : undefined} openTable={entry=>openTable(entry,true)}
          details={(entry,inspect,refresh)=>{
            const limited = !!directory.unknown || !directory.byId.has(entry.id);
            return <>
              {limited ? <small>完整目录未加载或对象未唯一匹配。加载完整目录后可核对反向引用和固定对象。</small>
                : <div className="cb-objects-actions">{pinButton(entry)}</div>}
              <ObjectDetails online connectionId={connection.id} dialect={connection.type as SqlDialect} item={entry}
                directory={directory} inspect={inspect} session={session} limited={limited} refresh={refresh}/>
            </>;
          }}/> : manage ? <>
          <div className="cb-objects-actions">
            <Button size="sm" onClick={()=>setManage(false)} disabled={local.busy}><ArrowLeft size={14}/>返回对象列表</Button>
            <b>本机固定 · {local.pins.length}</b>
          </div>
          {!local.pins.length && <small>{local.busy?'正在读取…':'在对象列表中选择「保存到本机」。'}</small>}
          {local.pins.map(pin=>{
            const entry = local.resolve(pin);
            const label = pin.object ? [pin.object.database,pin.object.schema,pin.object.name].filter(Boolean).join(' / ')
              + ' · ' + (pin.object.type==='table'?'表':'视图') : '原连接配置已变化 · '+pin.id.slice(0,8);
            return <div className="cb-objects-actions cb-objects-saved" key={pin.id}>
              <span>{label}{pin.object && !entry && <small>对象缺失、类型变化或目录不唯一</small>}</span>
              <Button size="sm" disabled={local.busy || !entry} aria-label={'打开本机固定项 '+label}
                onClick={()=>void local.apply({kind:'open',id:pin.id},t=>{if(mounted.current) openTable(t);})}>打开</Button>
              <Button size="sm" disabled={local.busy} aria-label={'移除本机固定 '+label}
                onClick={()=>void local.apply({kind:'remove',id:pin.id})}>移除</Button>
            </div>;
          })}
        </> : item ? <>
          <div className="cb-objects-actions">
            <Button size="sm" onClick={()=>setTrail(old=>old.slice(0,-1))}>
              <ArrowLeft size={14}/>{trail.length>1?'返回上个对象':'返回对象列表'}
            </Button>
            <b>{item.label}</b>{pinButton(item)}
            <Button variant="primary" size="sm" onClick={()=>openTable(item)}>打开{item.type==='table'?'表':'视图'}</Button>
          </div>
          <ObjectDetails key={item.id} connectionId={connection.id} dialect={connection.type} item={item}
            directory={directory} inspect={inspect} session={session}/>
        </> : <>
          <div className="cb-objects-filters">
            <Field label="对象名称"><Input ref={input} type="search" placeholder="名称或完整路径" value={query}
              onChange={e=>{setQuery(e.target.value);setOffset(0);}}/></Field>
            <Field label="数据库"><Select value={database} onChange={e=>{setDatabase(e.target.value);setSchema('');setOffset(0);}}>
              <option value="">全部数据库</option>{databases.map(name=><option key={name}>{name}</option>)}
            </Select></Field>
            <Field label="Schema"><Select value={schema} disabled={!schemas.length}
              onChange={e=>{setSchema(e.target.value);setOffset(0);}}>
              <option value="">全部 Schema</option>{schemas.map(name=><option key={name}>{name}</option>)}
            </Select></Field>
            <Field label="对象类型"><Select value={type} onChange={e=>{setType(e.target.value);setOffset(0);}}>
              <option value="">全部类型</option><option value="table">表</option><option value="view">视图</option>
            </Select></Field>
          </div>
          <div className="cb-objects-actions">
            <label><input type="checkbox" checked={onlyPinned} onChange={e=>{setOnlyPinned(e.target.checked);setOffset(0);}}/> 仅固定项</label>
            <Button size="sm" onClick={()=>{setBulk(!bulk);setSelected(new Set());setNotice('')}}>
              {bulk?'退出批量管理':'批量管理'}
            </Button>
            {supportsOnlineSearch(connection.type) && <Button size="sm" onClick={()=>setOnline(true)}>在线查找</Button>}
            <Button size="sm" disabled={local.busy} onClick={()=>setManage(true)}>本机固定 · {local.pins.length}</Button>
            <span role="status">{results.length? (page+1)+'–'+limit+' / '+results.length+' 个对象':'没有匹配的可见对象'}</span>
            <Button size="sm" disabled={!page} onClick={()=>setOffset(page-OBJECT_BATCH)}>上一页</Button>
            <Button size="sm" disabled={limit>=results.length} onClick={()=>setOffset(limit)}>下一页</Button>
          </div>
          {bulk && <>
            <div className="cb-objects-actions">
              <span role="status">已选 {chosen.length} / 100 · 本页外 {chosen.length-checked}</span>
              <Button size="sm" disabled={!visible.length || selected.size+visible.length-checked>100}
                onClick={()=>choose(visible,!all)}>{all?'取消本页':'选择本页'}</Button>
              <Button size="sm" disabled={!chosen.length} onClick={()=>choose(chosen,false)}>清空选择</Button>
              <Button size="sm" disabled={!chosen.some(t=>!pins.has(t.id))}
                onClick={()=>changePins(chosen,true)}>固定所选</Button>
              <Button size="sm" disabled={!chosen.some(t=>pins.has(t.id))}
                onClick={()=>changePins(chosen,false)}>取消固定所选</Button>
              <Button size="sm" disabled={!chosen.length} onClick={()=>void copyList()}>复制完整名称</Button>
              <Button size="sm" disabled={!chosen.length || chosen.length>8}
                onClick={()=>chosen.forEach(t=>openTable(t))}>打开所选</Button>
            </div>
            <small>翻页或筛选保留勾选。固定只在本次会话有效。打开所选会读取数据，一次至多 8 个对象。退出批量管理清空选择。</small>
            {notice && <span role="status">{notice}</span>}
            {!!chosen.length && supportsOnlineSearch(connection.type) &&
              <ObjectReferences key={JSON.stringify([...selected])} items={chosen} batch directory={directory} inspect={inspect}
                connectionId={connection.id} session={session}/>}
          </>}
          {results.length>0 && <div className="cb-objects-grid" key={page}>
            <table className="cbui-table" aria-label="匹配对象">
              <thead><tr><th>数据库 / Schema / 对象</th><th>类型</th><th>操作</th></tr></thead>
              <tbody>{visible.map(t=><tr key={t.id}>
                <td>{bulk && <input type="checkbox" className="mr-2" aria-label={'选择对象 '+t.label}
                  disabled={!selected.has(t.id) && selected.size>=100} checked={selected.has(t.id)}
                  onChange={e=>choose([t],e.target.checked)}/>}
                  <button className="cb-objects-link" onClick={()=>inspect(t)}>{t.label}</button></td>
                <td>{t.type==='table'?'表':'视图'}</td>
                <td>{pinButton(t)}<Button size="sm" aria-label={'打开 '+t.label} onClick={()=>openTable(t)}>打开</Button></td>
              </tr>)}</tbody>
            </table>
          </div>}
          <small><Search size={12}/> 选择对象名称查看列、DDL、外键和视图依赖。</small>
        </>}
      </div>
    </DialogBody>
  </Dialog>;
}

interface DetailsProps {
  connectionId: string;
  session: ActiveConnectionState;
  dialect: SqlDialect;
  item: CatalogEntry;
  directory: ObjectCatalog;
  inspect: (target: CatalogEntry)=>void;
  limited?: boolean;
  online?: boolean;
  refresh?: () => void;
}

function ObjectDetails(props: DetailsProps) {
  const {item,directory,dialect,connectionId,session,inspect} = props;
  const [structure,setStructure] = useState<TableStructure>();
  const [error,setError] = useState('');
  const [retry,setRetry] = useState(0);
  const read = async (entry: CatalogEntry) => {
    const check = () => {
      if (useAppStore.getState().statuses[connectionId] !== session) throw new Error('当前连接已切换。');
    };
    check();
    const value = props.online && entry === item
      ? await useAppStore.getState().loadTableStructure(connectionId,entry.database,entry.name,entry.schema,true)
      : await getApi().sql.getTableStructure(connectionId,entry.database,entry.name,entry.schema);
    check();
    if (!value) throw Error('未能读取对象结构，请核对当前账号权限和连接状态。');
    return validateStructure(entry,value);
  };
  useEffect(()=>{
    let active = true;
    setError('');
    void read(item).then(data=>{ if (active) setStructure(data); },err=>{ if (active) setError(formatError(err)); });
    return ()=>{ active=false; };
  },[item,retry]);
  const references = supportsOnlineSearch(dialect)
    ? <ObjectReferences key={item.id} items={[item]} connectionId={connectionId} session={session}
        inspect={inspect} online={props.online} directory={directory}/>
    : item.type==='view' ? <small>视图依赖未知。当前引擎不支持核对。</small> : null;
  if (error) return <><Alert tone="danger">结构与依赖未知。{error} <Button size="sm"
    onClick={props.refresh ?? (()=>setRetry(n=>n+1))}>重新读取</Button></Alert>{references}</>;
  if (!structure) return <p role="status">正在读取对象结构…</p>;
  const ddl = printableDdl(item,structure.ddl);
  const keys = structure.foreignKeys;
  return <>
    <details>
      <summary>列 {structure.columns.length} · 索引 {structure.indexes.length}</summary>
      <div className="cb-objects-grid">
        <table className="cbui-table"><thead><tr><th>列</th><th>类型</th><th>约束</th></tr></thead>
          <tbody>{structure.columns.map(c=><tr key={c.name}><td>{c.name}</td><td>{c.type}</td>
            <td>{c.primaryKey?'主键':c.nullable?'可为空':'非空'}</td></tr>)}</tbody>
        </table>
        {structure.indexes.map(i=><p key={i.name}>{i.unique?'唯一索引':'索引'} {i.name} ({i.columns.join(', ')})</p>)}
      </div>
    </details>
    {ddl ? <details><summary>查看 DDL</summary>
      <small>连接器返回的定义可能由列信息生成，仅供核对。请在分享前检查敏感内容。</small>
      <pre>{ddl}</pre>
    </details> : <small>DDL 未知，连接器未返回与对象类型匹配的定义。</small>}
    {references}
    {item.type !== 'view' && <>
      <section><b>引用的表 · {keys.length} 个外键列映射</b>
        {!keys.length && <p>连接器未返回外键。</p>}
        {keys.map((fk,i)=>{
          const other = !props.limited && resolveForeignKey(directory,item,fk,dialect);
          return <p key={i}>{fk.name} · {fk.column} → {other && structure.columns.some(c=>c.name===fk.column)
            ? <button className="cb-objects-link" disabled={other.id===item.id} onClick={()=>inspect(other)}>{other.label}</button>
            : <span>{[fk.referencedSchema,fk.referencedTable].filter(Boolean).join('.')}（目标未知）</span>}.{fk.referencedColumn}</p>;
        })}
      </section>
      {!props.limited && <IncomingKeys {...props} read={read} structure={structure}/>}
    </>}
  </>;
}

function IncomingKeys({item,directory,dialect,structure,read,inspect}: DetailsProps & {
  structure: TableStructure; read: (entry: CatalogEntry)=>Promise<TableStructure>;
}) {
  const [verified,setVerified] = useState(()=>new Map<string,Incoming>([
    [item.id,incomingFrom(directory,item,structure,item,structure,dialect)],
  ]));
  const [progress,setProgress] = useState('');
  const [stopped,setStopped] = useState(false);
  const job = useRef<AbortController | null>(null);
  useEffect(()=>()=>{ job.current?.abort(); job.current=null; },[]);
  const scope = crossDatabaseKeys(dialect) ? '此连接的可见表' : item.database+' 的可见表';
  const data = useMemo(()=>{
    const pending: CatalogEntry[] = [], failed: CatalogEntry[] = [], sources: CatalogEntry[] = [];
    let unknown = 0;
    for (const t of directory.items) {
      if (t.type!=='table' || !crossDatabaseKeys(dialect) && t.database!==item.database) continue;
      const result = verified.get(t.id);
      if (!result) pending.push(t);
      else if (result.error !== undefined) failed.push(t);
      else {
        if (result.keys.length) sources.push(t);
        unknown += result.unknown;
      }
    }
    return {pending,failed,sources,unknown};
  },[verified,item,directory,dialect]);
  const {pending,failed,sources,unknown} = data;
  const scan = async (entries: CatalogEntry[])=>{
    if (job.current) return;
    const run = new AbortController();
    job.current=run;
    setStopped(false);
    const report = (count:number) => setProgress('核对中 '+count+' / '+Math.min(entries.length,OBJECT_BATCH));
    report(0);
    try {
      const results = await readIncoming(directory,item,structure,dialect,entries,read,run.signal,report);
      if (job.current===run) {
        setVerified(previous=>new Map([...previous,...results]));
        setStopped(run.signal.aborted);
      }
    } finally {
      if (job.current===run) { job.current=null; setProgress(''); }
    }
  };
  return <section>
    <b>引用此表 · 已确认 {sources.length} 张表</b>
    <p>{scope} · 成功 {verified.size-failed.length} · 未读 {pending.length} · 失败 {failed.length}</p>
    <small>仅核对可见的外键。未读、失败或权限范围之外的依赖仍未知。{unknown>0 && unknown+' 处目标或列无法确认。'}</small>
    <div className="cb-objects-actions">
      {progress ? <>
        <span role="status">{progress}</span><Button size="sm" onClick={()=>{
          job.current?.abort(); setProgress('正在等待已发出的读取结束…');
        }}>停止核对</Button>
      </> : <>
        {pending.length>0 && <Button size="sm" onClick={()=>void scan(pending)}>核对下 {Math.min(pending.length,OBJECT_BATCH)} 张表</Button>}
        {failed.length>0 && <Button size="sm" onClick={()=>void scan(failed)}>重试失败项（{Math.min(failed.length,OBJECT_BATCH)}）</Button>}
        {stopped && <small>已停止，保留已返回的结果。</small>}
      </>}
    </div>
    {failed.length>0 && <details><summary>读取失败 · {failed.length}</summary>
      {failed.map(t=><p key={t.id}>{t.label} · {verified.get(t.id)?.error}</p>)}
    </details>}
    {sources.map(t=><p key={t.id}>
      <button className="cb-objects-link" disabled={item.id===t.id} onClick={()=>inspect(t)}>{t.label}</button>
      {verified.get(t.id)?.keys.map((fk,i)=><span key={i}> · {fk.name} ({fk.column} → {fk.referencedColumn})</span>)}
    </p>)}
  </section>;
}
