import React, { useRef, useState } from 'react';
import type { SqlDialect } from '@host/src/shared/utils/sqlUtils';
import { bindParameters, type ParameterType, type SqlParameter } from '@host/src/shared/utils/sqlParameters';
import { Alert, Button, Dialog, DialogBody, DialogFooter, Input, Select } from '@host/src/renderer/design-system/index';

export interface ParameterPrompt {
  names: string[];
  sql: string;
  dialect: SqlDialect;
  database: string;
  transaction: string;
  plan: boolean;
  preview: boolean;
  temporary?: boolean;
}

type Entry = { name: string; value: string; type: ParameterType | 'empty' };

export function SqlParameterDialog({prompt, onClose, onRun}: {
  prompt: ParameterPrompt; onClose: () => void; onRun: (sql: string,params:SqlParameter[]) => void;
}) {
  const [rows, setRows] = useState<Entry[]>(() => prompt.names.map(name=>({name,type:'text',value:''})));
  const [error, setError] = useState('');
  const first = useRef<HTMLInputElement>(null);
  const update = (idx: number, changes: Partial<Entry>) => {
    setError('');
    setRows(rows.map((r,i)=>i===idx ? {...r,...changes} : r));
  };
  const submit = () => {
    try {
      const params:SqlParameter[] = rows.map(r=>{
        if (r.type!=='empty' && r.type!=='null' && r.value==='') throw Error('请填写参数 :' + r.name + '，或明确选择空文本或 NULL。');
        return {...r,type:r.type==='empty' ? 'text' : r.type};
      });
      bindParameters(prompt.sql,prompt.dialect,params);
      onRun(prompt.sql,params);
    } catch (e) { setError((e as Error).message); }
  };
  return <Dialog open title="填写 SQL 参数" width={580} initialFocusRef={first} onClose={onClose}
    description={prompt.temporary ? '下一步核对语句和参数，取消会恢复只读。历史仅保存操作摘要。' :
      prompt.preview ? '只读预览不会执行写入，历史仅保存操作摘要。INSERT 拟写值、匹配样本和数据库日志可能包含参数值。' : '历史仅保存模板。数据库日志、执行计划和查询结果可能包含参数值。'}>
    <DialogBody>
      <div className="space-y-3 text-xs">
        <div className="break-all">{prompt.database || '默认库'} · {prompt.temporary ? '临时写入' : prompt.preview ? '只读预览' : prompt.transaction ? '手动事务' : '普通执行'}</div>
        <pre className="whitespace-pre-wrap break-all max-h-24 overflow-auto bg-[var(--cb-surface)] p-2 rounded">{prompt.sql}</pre>
        {rows.map(({name,type,value},idx)=><div key={name} className="space-y-1">
          <p className="break-all font-mono-code">:{name}</p>
          <div className="grid grid-cols-[7rem_minmax(0,1fr)] items-center gap-2">
            <Select aria-label={name+' 类型'} value={type}
              onChange={e=>update(idx,{type:e.target.value as Entry['type'],value:''})}>
              <option value="text">文本</option>
              <option value="number">数值</option>
              <option value="boolean">布尔</option>
              <option value="empty">空文本</option>
              <option value="null">NULL</option>
            </Select>
            {type==='boolean' ? <Select aria-label={name+' 值'} value={value} onChange={e=>update(idx,{value:e.target.value})}>
              <option value="">请选择</option><option value="true">TRUE</option><option value="false">FALSE</option>
            </Select> : type==='empty' || type==='null' ? <span>{type==='empty' ? "''" : "NULL"}</span>
            : <Input ref={idx===0 ? first : undefined} autoComplete="off" spellCheck={false}
              aria-label={name+' 值'} value={value} placeholder={type==='number' ? '整数或小数' : '无需加引号'}
              onChange={e=>update(idx,{value:e.target.value})} />}
          </div>
        </div>)}
        {error && <Alert tone="danger">{error}</Alert>}
      </div>
    </DialogBody>
    <DialogFooter>
      <Button onClick={onClose}>取消</Button>
      <Button variant="primary" onClick={submit}>{prompt.temporary ? '下一步' : prompt.preview ? '只读预览' : prompt.plan ? '查看执行计划' : '确认运行'}</Button>
    </DialogFooter>
  </Dialog>;
}
