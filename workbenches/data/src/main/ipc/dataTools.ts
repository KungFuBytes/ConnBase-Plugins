import { writeFile } from 'node:fs/promises';
import { requireValid } from '@host/src/main/tools/localToolPackage';
import { dialog, type BrowserWindow } from 'electron';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { BinlogPlugin } from '../plugins/binlogPlugin';
import { LocalToolStore } from '@host/src/main/tools/localTools';
import type { LocalTool } from '@host/src/shared/types/localTools';
import type { BinlogRequest, BinlogReport, BinlogScanRequest } from '@host/src/shared/types/binlog';
import { redactedBinlogReport } from '../tools/binlogRange';
import { LocalBinlogFiles } from '../tools/localBinlogFiles';

export function registerDataTools(
  window:()=>BrowserWindow|null, registry:ConnectionRegistry, tools:LocalToolStore,
  handle:<A extends unknown[]>(channel:string,fn:(...args:A)=>unknown)=>void,
  revision:()=>number, ensureActive:(value:number)=>void
) {
  const binlog = new BinlogPlugin(registry,tools);
  const localFiles = new LocalBinlogFiles(() => window()?.webContents.mainFrame);
  handle('binlog:check', (id: string, ref: Pick<LocalTool,'id'|'version'>) => binlog.check(id,ref));
  handle('binlog:read', (request: BinlogRequest, ref: Pick<LocalTool, 'id' | 'version'>) =>
    binlog.read(request, ref));
  handle('binlog:scan', (request:BinlogScanRequest, ref:Pick<LocalTool,'id'|'version'>) => {
    const target = window()!.webContents;
    return binlog.scan(request,ref,progress=>{
      if (target.isDestroyed() || window()?.webContents !== target) binlog.cancel(progress.requestId);
      else target.send('binlog:progress',progress);
    });
  });
  handle('binlog:cancel', (id:string) => binlog.cancel(id));
  handle('binlog:localCancel', (id: string) => localFiles.cancel(id));
  handle('binlog:localClose', (token: string) => localFiles.close(token));
  handle('binlog:localPage', (id: string, token: string, firstRow: number) => localFiles.page(id, token, firstRow));
  handle('binlog:localExport', (token: string) => localFiles.export(token, async () => {
    const selected = await dialog.showSaveDialog(window()!, {
      title: '导出全文件脱敏事务摘要', defaultPath: 'binlog-transactions.json',
      filters: [{ name: 'JSON', extensions: ['json'] }],
    });
    return selected.canceled ? undefined : selected.filePath;
  }));
  handle('binlog:local', async (id: string, ...args: unknown[]) => {
    requireValid(args.length === 0, '无效的本地日志请求');
    return localFiles.open(id, async () => {
      const selected = await dialog.showOpenDialog(window()!, {
        title: '选择已轮换的 MySQL 8 原始 Binlog · 只读预览', properties: ['openFile', 'dontAddToRecent'],
      });
      return selected.canceled ? undefined : selected.filePaths[0];
    });
  });
  handle('binlog:export', async (report:BinlogReport) => {
    const epoch = revision();
    const json = redactedBinlogReport(report);
    const selected = await dialog.showSaveDialog(window()!, {
      title:'导出脱敏 Binlog 摘要', defaultPath:'binlog-summary.json',
      filters:[{name:'JSON',extensions:['json']}],
    });
    if (selected.canceled || !selected.filePath) return false;
    ensureActive(epoch);
    if (!/\.json$/i.test(selected.filePath)) throw new Error('请将摘要保存为 JSON 文件。');
    await writeFile(selected.filePath,json,{encoding:'utf8',mode:0o600});
    return true;
  });
  return () => { localFiles.close(); binlog.cancelAll(); };
}
