import { dialog, type BrowserWindow } from 'electron';
import type { WorkspaceAccess } from '@host/src/main/security/access';
import { SqlScriptFiles } from '../io/sqlScriptFiles';

const filters = [{name:'SQL 脚本', extensions:['sql']}];

async function protectPath<T>(action: () => Promise<T>) {
  try { return await action(); }
  catch (e) {
    if (e && typeof e === 'object' && 'code' in e) {
      throw Error('无法读写脚本，请检查目录权限、磁盘空间和文件系统是否支持原子保存。');
    }
    throw e;
  }
}

export function registerSqlScripts(access: WorkspaceAccess, windowFor: () => BrowserWindow | null) {
  let files: SqlScriptFiles | undefined;
  let current: BrowserWindow | undefined;
  let revision = -1;
  function session() {
    const win = windowFor();
    if (!win || win.isDestroyed()) throw Error('主窗口不可用。');
    const epoch = access.epoch;
    if (current !== win) {
      current = win;
      const reset = () => { if (current === win) files = undefined; };
      win.webContents.on('did-navigate',reset);
      win.webContents.on('render-process-gone',reset);
      win.webContents.once('destroyed',reset);
      files = undefined;
    }
    if (!files || revision !== epoch) {
      revision = epoch;
      files = new SqlScriptFiles();
    }
    const active = files;
    const check = () => {
      access.requireOpen(epoch);
      if (files !== active || win.isDestroyed() || windowFor() !== win) throw Error('脚本会话已结束。');
    };
    return {win, active, check};
  }

  access.handle('sql:openScript', async () => {
    const {win,active,check} = session();
    const {canceled,filePaths} = await dialog.showOpenDialog(win, {
      title:'打开 UTF-8 SQL 脚本', filters, properties:['openFile'],
    });
    check();
    if (canceled || !filePaths[0]) return null;
    return protectPath(() => active.open(filePaths[0]));
  });
  access.handle('sql:saveScript', async (_event,id: string|null,text: string) => {
    const {win,active,check} = session();
    if (id !== null) return protectPath(()=>active.save(id,text,check));
    const {canceled,filePath} = await dialog.showSaveDialog(win, {
      title:'另存为新的 SQL 脚本', defaultPath:'query.sql', filters,
    });
    check();
    if (canceled || !filePath) return null;
    return protectPath(()=>active.create(filePath,text,check));
  });
  access.handle('sql:releaseScript', (_event,id: string) => session().active.release(id));
}
