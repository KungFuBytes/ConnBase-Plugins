import React from 'react';
import { X } from 'lucide-react';
import { Button, Input, Select } from '@host/src/renderer/design-system/index';
import type { LocalGridFilter } from './localGrid';

interface Props {
  fields:string[];
  options:{key:string;label:string}[];
  current:LocalGridFilter;
  update:(updated:LocalGridFilter)=>void;
  input:React.Ref<HTMLInputElement>;
  close:()=>void;
  disabled:boolean;
  count:number;
  total:number;
  hiddenSelected:number;
  hiddenChanges:number;
  clearHidden:()=>void;
}

export function GridPageFind({fields,options,current,update,input,close,disabled,count,total,
  hiddenSelected,hiddenChanges,clearHidden}:Props) {
  const {query,field,value,sort}=current;
  return (
    <div role="search" aria-label="查找本页原值"
      className="shrink-0 flex items-center flex-wrap gap-1.5 border-b border-[var(--cb-border)] bg-[var(--cb-surface)] px-3 py-1.5 text-xs text-[var(--cb-secondary)]">
      <div className="min-w-0 flex-[1_1_148px] max-w-[260px]">
        <Input type="search" autoFocus ref={input} disabled={disabled} size="sm" aria-label="本页搜索"
          autoComplete="off" spellCheck={false} placeholder="查找本页原值" value={query}
          onKeyDown={event=>{
            if (event.key==='Escape' && !event.nativeEvent.isComposing) {
              event.preventDefault();
              close();
            }
          }}
          onChange={event=>update({...current,query:event.target.value})} />
      </div>
      <div className="min-w-0 flex-[1_1_110px] max-w-[180px]">
        <Select size="sm" aria-label="本页字段" disabled={disabled} value={field} title={field || '按所有字段查找'}
          onChange={event=>update({...current,field:event.target.value,value:'',sort:''})}>
          <option value="">全部字段</option>
          {fields.map(name=><option value={name} key={name}>{name}</option>)}
        </Select>
      </div>
      <div className="min-w-0 flex-[1_1_110px] max-w-[200px]">
        <Select size="sm" aria-label="本页值" disabled={disabled || !field} value={value}
          title={field?'只显示等于选定原值的行':'请先选择字段'}
          onChange={event=>update({...current,value:event.target.value})}>
          <option value="">全部值</option>
          {options.map(item=><option key={item.key} value={item.key}>{item.label}</option>)}
        </Select>
      </div>
      <div className="min-w-0 basis-28">
        <Select size="sm" aria-label="本页排序" disabled={disabled || !field} value={sort}
          title={field?'按所选字段在本页排序':'请先选择字段'}
          onChange={event=>update({...current,sort:event.target.value as LocalGridFilter['sort']})}>
          <option value="">原始顺序</option>
          <option value="asc">本页升序</option>
          <option value="desc">本页降序</option>
        </Select>
      </div>
      <span role="status" className="whitespace-nowrap tabular-nums">本页 {count} / {total} 行</span>
      <Button variant="ghost" size="sm" aria-label="退出本页查找" disabled={disabled} title="退出本页查找 (Esc)" onClick={close}>
        <X size={14} />
      </Button>
      {hiddenSelected>0 && <div role="status" className="flex items-center flex-wrap gap-1 text-[var(--cb-warning)]">
        <span>已选中 {hiddenSelected} 行未显示</span>
        <Button variant="ghost" size="sm" disabled={disabled} onClick={clearHidden}>取消隐藏行勾选</Button>
      </div>}
      {hiddenChanges>0 && <span role="status" className="text-[var(--cb-warning)]">{hiddenChanges} 项暂存变更未显示</span>}
      <span className="text-[11px]">只查本页原值，批改、传输和导出范围不变</span>
    </div>
  );
}
