import type { ConnectionConfig } from '@host/src/shared/types/connection';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { useAppStore } from '@host/src/renderer/store/useAppStore';

export function openConnectionView(conn: ConnectionConfig, source: 'shortcut' | 'toolbar' | 'tree' | 'connect') {
  const { openTab, sqlTrees, tabs } = useAppStore.getState();
  const {id:connectionId,type:dbType,name}=conn;
  if (source==='connect' && dbType!=='ssh')return;
  if (isSqlDb(dbType)) {
    const database=sqlTrees[connectionId]?.databases[0]?.name || conn.database;
    openTab({connectionId,dbType,database,kind:'sql-query',
      title:source==='shortcut'?'SQL 查询 '+(tabs.length+1):'查询 · '+name,
      initialSql:source==='toolbar'?'-- 在此编写 SQL，按 Ctrl+Enter 执行\n':''},false);
  } else if (dbType==='redis' && source==='toolbar') {
    openTab({connectionId,dbType,kind:'redis-browser',title:'Redis DB'+(conn.redisDb??0)+' · '+name,redisDb:conn.redisDb??0},true);
  } else if (dbType==='ssh') {
    if (source==='connect'||source==='toolbar') {
      openTab({connectionId,dbType,kind:'ssh-sftp',title:'SSH+SFTP · '+name,sftpInitialPath:conn.sftpHomePath||'~'},true);
    } else openTab({connectionId,dbType,kind:'ssh-terminal',title:'SSH · '+name},false);
  } else if (dbType==='redis'||dbType==='mongodb'||dbType==='elasticsearch') {
    const title=dbType==='redis'?'Redis CLI':dbType==='elasticsearch'?'ES Console':'Mongo Shell';
    openTab({connectionId,dbType,kind:'terminal',title:title+' · '+name,
      database:conn.database || (dbType==='mongodb'?'admin':undefined),redisDb:conn.redisDb},false);
  }
}
