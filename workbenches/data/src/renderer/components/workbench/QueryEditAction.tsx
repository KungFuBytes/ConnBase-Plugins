import React,{useRef,useState} from 'react';
import type {QueryChange, QueryEditField, QueryEditPreview, QueryValue} from '@host/src/shared/types/queryEdits';
import {formatError} from '@host/src/shared/utils/formatters';
import {Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select, Textarea} from '@host/src/renderer/design-system/index';
import {getApi} from '@host/src/renderer/services/api';

type Draft={text:string;empty:boolean};
const initial=(field:QueryEditField):Draft=>({text:String(field.value??''),empty:field.value===null});
const display=(v:QueryValue)=>v===null?'NULL':JSON.stringify(v);
function parse(field:QueryEditField,draft:Draft):QueryValue|undefined {
  if(draft.empty) return null;
  const {text}=draft;
  if(field.kind==='boolean') return text==='true'?true:text==='false'?false:undefined;
  if(field.kind==='integer') return /^(0|-?[1-9]\d*)$/.test(text) && Number.isSafeInteger(Number(text))?Number(text):undefined;
  return text.length<=65536 && !text.includes('\x00')?text:undefined;
}

export function QueryEditAction({source,row,onUpdated}:{source:string;row:number;onUpdated:()=>void}) {
  const [preview,setPreview]=useState<QueryEditPreview>();
  const [loading,setLoading]=useState(false);
  const [busy,setBusy]=useState(false);
  const [review,setReview]=useState(false);
  const [discard,setDiscard]=useState(false);
  const [error,setError]=useState('');
  const [drafts,setDrafts]=useState(new Map<string,Draft>());
  const cancel=useRef<HTMLButtonElement>(null);
  const changes:QueryChange[]=[];
  let invalid=false;
  for(const field of preview?.fields??[]) {
    const draft=drafts.get(field.name);
    if(!draft) continue;
    const value=parse(field,draft);
    if(value===undefined) invalid=true;
    else if(value!==field.value) changes.push({name:field.name,value});
  }
  const dirty=invalid || changes.length>0;
  async function open() {
    setError('');
    setLoading(true);
    try { setPreview(await getApi().sql.prepareQueryEdit(source,row)); }
    catch(e) { setError(formatError(e)); }
    finally { setLoading(false); }
  }
  function reset() {
    setPreview(undefined);
    setDrafts(new Map());
    setReview(false);
    setError('');
    setDiscard(false);
  }
  function close() {
    if(busy) return;
    if(discard) setDiscard(false);
    else if(dirty) setDiscard(true);
    else reset();
  }
  async function submit() {
    if(busy || !preview || invalid || !changes.length || !review) return;
    setBusy(true);
    setError('');
    try {
      await getApi().sql.applyQueryEdit({source,row,token:preview.token,changes});
      reset();
      onUpdated();
    } catch(e) {setError(formatError(e));}
    finally {setBusy(false);}
  }
  return <>
    <Button size="sm" busy={loading} onClick={open}>编辑此行</Button>
    <Dialog open={!!preview || !!error} title={discard?'放弃未提交的修改？':!preview?'结果只读':review?'核对单行修改':'编辑查询结果'}
      onClose={close} width={640} initialFocusRef={cancel}>
      <DialogBody>
        {discard?<p className="text-sm">放弃后，本次输入将被清除。</p>:<div className="space-y-3 text-xs">
          {preview && <>
            <p className="break-all">{preview.production && <strong className="text-[var(--cb-danger)]">生产环境 · </strong>}
              {preview.target}</p>
            <p className="font-mono-code whitespace-pre-wrap break-all">主键 · {preview.keys.map(k=>k.name+' = '+display(k.value)).join('，')}</p>
            {review?<div className="space-y-3">
              {changes.map(c=><div key={c.name} className="border-t border-[var(--cb-border)] pt-2">
                <strong>{c.name}</strong>
                <div className="font-mono-code break-all">原值　{display(preview.fields.find(f=>f.name===c.name)!.value)}</div>
                <div className="font-mono-code break-all">新值　{display(c.value)}</div>
              </div>)}
              <p>独立提交 1 行、{changes.length} 列。按完整主键和变更列原值核对，冲突时停止。提交后请重新查询。</p>
            </div>:<>
              <p>仅显示可核对的非主键字段。文本留空会保存空字符串。</p>
              {preview.fields.map(field=>{
                const draft=drafts.get(field.name)??initial(field);
                const set=(patch:Partial<Draft>)=>setDrafts(old=>new Map(old).set(field.name,{...draft,...patch}));
                const props={'aria-label':field.name,value:draft.text,disabled:draft.empty,
                  onChange:(e:React.ChangeEvent<HTMLInputElement|HTMLTextAreaElement|HTMLSelectElement>)=>set({text:e.target.value})};
                const value=parse(field,draft);
                return <div key={field.name} className="space-y-1">
                  <div className="flex gap-2 flex-wrap items-center">
                    <strong className="break-all">{field.name} · {field.type}</strong>
                    {field.nullable && <label><input type="checkbox" aria-label={field.name+' 设为 NULL'} checked={draft.empty}
                      onChange={e=>set({empty:e.target.checked})}/> NULL</label>}
                    {field.value!==value && <Button size="sm" variant="ghost" onClick={()=>set(initial(field))}>还原</Button>}
                  </div>
                  {field.kind==='text'?<Textarea {...props} rows={2} maxLength={65536}/>:
                    field.kind==='integer'?<Input {...props}/>:<Select {...props}>
                      <option value="" disabled>请选择</option><option>true</option><option>false</option>
                    </Select>}
                  {value===undefined && <span className="text-[var(--cb-danger)]">
                    {field.kind==='integer'?'请输入可精确表示的整数，不保留前导零。':'请核对输入值。'}</span>}
                </div>;
              })}
            </>}
          </>}
          {error && <Alert tone="warning">{error}</Alert>}
        </div>}
      </DialogBody>
      <DialogFooter>
        {discard?<><Button onClick={()=>setDiscard(false)}>保留输入</Button><Button onClick={reset}>放弃修改</Button></>:<>
          <Button ref={cancel} disabled={busy} onClick={close}>取消</Button>
          {preview && (review?<><Button disabled={busy} onClick={()=>{setReview(false);setError('');}}>返回修改</Button>
            <Button variant="primary" busy={busy} onClick={submit}>提交 1 行</Button></>:
            <Button variant="primary" disabled={invalid || !changes.length} onClick={()=>setReview(true)}>核对变更</Button>)}
        </>}
      </DialogFooter>
    </Dialog>
  </>;
}
