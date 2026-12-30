import fs from 'node:fs';
import { app, dialog, powerMonitor } from 'electron';
import { TemporarySqlWrites, temporaryFailureOutcome, type TemporarySqlOpen, type TemporarySqlRequest } from './temporarySql';
import type { ApplyMutationsRequest, DDLChangeRequest, TableDataRequest } from '@host/src/shared/types/database';
import type { EsRestRequest, EsSearchRequest, MongoCommandRequest, MongoFindRequest, RedisMutationRequest, RedisScanRequest } from '@host/src/shared/types/nosql';
import type { ExportRequest, ExportResult, CsvStreamRequest, ImportRequest, ImportResult } from '@host/src/shared/types/workspace';
import { exportDatasetToFile, handleImportRequest, publishFile } from '../io/importExport';
import { IoJobs } from '@host/src/main/io/jobs';
import { CsvImports } from '../io/csvImports';
import { LargeComparisons } from '../io/comparisonReports';
import { ComparisonError } from '@host/src/shared/utils/comparisonRows';
import type { LargeComparisonRequest, LargeComparisonResult } from '@host/src/shared/types/rowComparison';
import { TableTransfers } from '../io/transfer';
import { TransferBatches } from '../io/transferBatch';
import { TransferRecoveries } from '../io/transferRecovery';
import { TableReplacements } from '../io/tableReplacement';
import type { ReplaceRequest, ReplaceResult } from '@host/src/shared/types/transfer';
import type { TransferRecoveryRequest } from '@host/src/shared/types/transfer';
import type { TransferBatchRequest, TransferBatchResult } from '@host/src/shared/types/transfer';
import type { TransferRequest, TransferResult } from '@host/src/shared/types/transfer';
import { getGridData, applyGridMutations } from './tableGrid';
import { DesignerPreviews } from './tableDdl';
import { CatalogSearch } from './catalogSearch';
import type { CatalogRequest } from '@host/src/shared/types/catalog';
import { SchemaDeployments } from './schemaDeployment';
import type { SchemaDeploymentRequest } from '@host/src/shared/types/schemaDeployment';
import { ManualSqlSessions } from './manualSql';
import { registerSqlScripts } from './sqlScripts';
import { previewDml } from './dmlPreview';
import { QueryEdits } from './queryEdits';
import { bindParameters, hideParameterDetails, type SqlParameter } from '@host/src/shared/utils/sqlParameters';
import { approveSqlWrite, ProductionDeclined, type WriteTarget } from '@host/src/main/ipc/production';
import { isProduction } from '@host/src/shared/utils/production';
import { ActivityArchives, readSqlActivity, validateActivityRequest } from './sqlActivity';
import { readSlowLog, validateSlowLogRequest } from '../tools/slowLog';
import type { DmlPreviewRequest } from '@host/src/shared/types/dmlPreview';
import { buildExplainStatement } from '@host/src/shared/utils/sqlFormatter';
import { isSqlDb } from '@host/src/shared/utils/sqlUtils';
import { manageObjectPins } from '@host/src/main/ipc/objectPins';
import type { ObjectPinRequest } from '@host/src/shared/types/objectPins';
import type { HostContext } from '@host/src/main/ipc/registerHandlers';

export function registerDataHandlers(params:HostContext) {
  const { getMainWindow, store, registry, agentStore, orchestrator, mcpBridge } = params;

  const { handle } = params.access;
  const activityArchives = new ActivityArchives(registry, store);

  async function reviewWrite(id:string,target:WriteTarget) {
    const epoch=params.access.epoch;
    const owner=getMainWindow();
    const current=()=>{
      params.access.requireOpen(epoch);
      if (!owner || owner.isDestroyed() || owner!==getMainWindow()) throw Error('窗口已更换，请重新确认。');
      return registry.getSession(id);
    };
    return approveSqlWrite(current,target,async detail=>{
      const reply=await dialog.showMessageBox(owner!,{
        type:'warning',title:'生产环境保护',message:'允许本次生产环境操作？',detail,
        buttons:['取消','确认执行'],defaultId:0,cancelId:0,noLink:true,
      });
      return reply.response===1;
    });
  }

  // ─── SQL Handlers ────────────────────────────────────────────
  registerSqlScripts(params.access, getMainWindow);
  handle('sql:objectPins', (_e, request: ObjectPinRequest) => {
    const epoch = params.access.epoch;
    return manageObjectPins(store, registry, request, () => params.access.requireOpen(epoch));
  });

  const catalogSearch=new CatalogSearch(registry);
  handle('sql:catalog',(event,req:CatalogRequest)=>{
    const epoch=params.access.epoch;
    return catalogSearch.run(event.sender,req,epoch,()=>{
      params.access.requireOpen(epoch);
      params.access.requireOwner(event);
    });
  });
  handle('sql:getSchemaTree', async (_e, connectionId: string) => {
    return registry.getSqlAdapter(connectionId).getSchemaTree();
  });

  handle(
    'sql:getTableStructure',
    async (_e, connectionId: string, database: string, table: string, schema?: string) => {
      return registry.getSqlAdapter(connectionId).getTableStructure(database, table, schema);
    }
  );

  handle('sql:getTableData', async (_e, req: TableDataRequest) => {
    const session = registry.getSession(req.connectionId);
    const data = await getGridData(registry, req);
    if (registry.getSession(req.connectionId) !== session) throw Error('连接已更换，请重新加载。');
    return params.snapshots.sources.grid(req, data);
  });

  const runningSql=new Map<string,AbortController>();
  const transactions = new ManualSqlSessions(registry);
  const edits = new QueryEdits(registry,params.snapshots.sources,reviewWrite);
  handle('sql:prepareQueryEdit', (_e,source:string,row:number)=>edits.prepare(source,row));
  handle('sql:applyQueryEdit', (event,req:import('@host/src/shared/types/queryEdits').QueryEditRequest)=>{
    const epoch=params.access.epoch;
    return edits.apply(req,()=>{
      params.access.requireOpen(epoch);
      params.access.requireOwner(event);
    });
  });
  handle('sql:executionOptions', (_event, connectionId: string) => {
    const {adapter,config} = registry.getSession(connectionId);
    return {
      cancel: adapter.capabilities?.['sql.cancel-query'] === true,
      bound: typeof adapter.capabilities?.['sql.bound-query']==='function',
      manual: !config.readOnly && typeof adapter.capabilities?.['sql.manual-transaction'] === 'function',
    };
  });
  handle('sql:beginTransaction', (event, tab: string, id: string, db?: string) => transactions.open(event.sender,tab,id,db));
  handle('sql:transactionActive', (event, token: string) => transactions.active(event.sender,token));
  handle('sql:finishTransaction', async (event, token: string, commit: boolean) => {
    if (commit) {
      const source=transactions.source(event.sender,token);
      const epoch=params.access.epoch;
      if (source.protectedWrite) {
        await reviewWrite(source.session.config.id,{database:source.database,action:'提交手动事务',
          unscoped:!isProduction(source.session.config,source.database)});
      } else {
        const owner=getMainWindow();
        if(!owner || owner.isDestroyed()) throw Error('窗口已更换，请重新确认。');
        const result=await dialog.showMessageBox(owner,{type:'warning',title:'提交手动事务',
          message:'提交当前标签页事务中的所有更改？',
          detail:source.session.config.name+' / '+(source.database||'默认库'),
          buttons:['取消','提交'],defaultId:0,cancelId:0,noLink:true});
        if (result.response!==1) throw Error('已取消提交，事务尚未结束。');
      }
      params.access.requireOpen(epoch);
      params.access.requireOwner(event);
      if(!source.unchanged()) throw Error('事务已变化，请重新核对。');
    }
    return transactions.finish(event.sender,token,commit);
  });
  handle('sql:cancelQuery', (event,requestId:string)=>{
    runningSql.get(event.sender.id+'/'+requestId)?.abort();
  });
  const cancellable = async <T>(event: Electron.IpcMainInvokeEvent, requestId:string|undefined, run:(signal?:AbortSignal)=>Promise<T>)=>{
    if(!requestId)return run();
    const key=event.sender.id+'/'+requestId;
    if(runningSql.has(key))throw new Error('查询正在执行中。');
    const controller=new AbortController();
    const stop=()=>controller.abort();
    const sender=event.sender;
    runningSql.set(key,controller);
    sender.once('destroyed',stop);
    try {return await run(controller.signal);}
    finally {sender.removeListener('destroyed',stop);runningSql.delete(key);}
  };
  let readingSlowLog = false;
  handle('sql:slowLog', (event, request: unknown, ...extra: unknown[]) => {
    validateSlowLogRequest(request);
    if (extra.length) throw Error('慢日志不接受外部路径。');
    if (readingSlowLog) throw Error('请先完成或取消正在读取的慢日志。');
    const window = getMainWindow();
    if (!window) throw Error('主窗口不可用。');
    const epoch = params.access.epoch;
    return cancellable(event, request.requestId, async signal => {
      const active = () => {
        params.access.requireOpen(epoch);
        params.access.requireOwner(event);
        if (signal?.aborted) throw Error('已取消慢日志分析。');
      };
      readingSlowLog = true;
      try {
        const selected = await dialog.showOpenDialog(window, {
          title:'选择已轮换的慢日志文件 · 只读', properties:['openFile','dontAddToRecent'],
        });
        active();
        if (selected.canceled || !selected.filePaths[0]) return null;
        return await readSlowLog(selected.filePaths[0], request.format, request.window, active, (read, size) => {
          active();
          event.sender.send('sql:slowLogProgress', { requestId:request.requestId, read, size });
        });
      } finally { readingSlowLog = false; }
    });
  });
  const temporary = new TemporarySqlWrites(registry,store,params.access,async target=>{
    const owner=getMainWindow();
    if(!owner || owner.isDestroyed()) return false;
    const clean=(s:string)=>s.replace(/[\x00-\x1f\x7f\u202a-\u202e\u2066-\u2069]/g,'�').slice(0,180);
    const result=await dialog.showMessageBox(owner,{
      type:'warning',title:'临时写入授权',
      message:(target.production?'生产环境 · ':'')+'允许此 SQL 标签页在 '+target.minutes+' 分钟内单独提交写入？',
      detail:clean(target.name)+' / '+clean(target.database)+'\n仅允许逐条提交简单的新增、修改或删除。数据库账号仍需写权限。原会话和自动化工具继续只读。',
      buttons:['取消','临时允许写入'],defaultId:0,cancelId:0,noLink:true,
    });
    return result.response===1;
  },reviewWrite);
  const clearTemporary=()=>{
    temporary.clear();
    const win=getMainWindow();
    if(win && !win.isDestroyed() && !win.webContents.isDestroyed()) win.webContents.send('sql:temporaryWriteCleared');
  };
  // These events must revoke the lease even when the workspace password is disabled.
  powerMonitor.on('lock-screen',clearTemporary);
  powerMonitor.on('suspend',clearTemporary);
  app.on('before-quit',()=>temporary.clear());
  handle('sql:openTemporaryWrite',(event,req:TemporarySqlOpen)=>temporary.open(event,req));
  handle('sql:revokeTemporaryWrite',(event,token:string)=>temporary.revoke(event,token));
  handle('sql:executeTemporaryWrite',(event,requestId:string,req:TemporarySqlRequest)=>{
    if(typeof requestId!=='string' || !/^[\w-]{1,100}$/.test(requestId) || !req || typeof req.connectionId!=='string')
      throw Error('临时写入请求无效。');
    const {config}=registry.getSession(req.connectionId);
    const started=Date.now();
    const epoch=params.access.epoch;
    return cancellable(event,requestId,async signal=>{
      let state:'success'|'cancelled'|'error'='error';
      let count:number|undefined;
      let errorMessage:string|undefined;
      try {
        const result=await params.events.query('temporary',signal,()=>temporary.execute(event,req,signal));
        state=result.hasError?'error':'success';
        count=result.results[0]?.affectedRows;
        return result;
      } catch(error) {
        const outcome=temporaryFailureOutcome(error,!!signal?.aborted);
        state=outcome.status;
        count=outcome.rowCount;
        errorMessage=outcome.errorMessage;
        throw error;
      } finally {
        if(params.access.ready && params.access.epoch===epoch) {
          try {
            store.addHistory({connectionId:config.id,connectionName:config.name,dbType:config.type,
              database:typeof req.database==='string' && req.database.length<=128?req.database:undefined,
              temporaryWrite:true,statement:'-- 临时写入 · 单条事务',durationMs:Date.now()-started,status:state,rowCount:count,errorMessage});
          } catch {
            if(state==='success') throw Error('临时写入已提交，历史保存失败。请回读确认，勿重复提交。');
          }
        }
      }
    });
  });
  handle('sql:activity', (event, request:unknown)=>{
    validateActivityRequest(request);
    const epoch=params.access.epoch;
    const check=()=>{
      params.access.requireOpen(epoch);
      params.access.requireOwner(event);
    };
    return cancellable(event,request.requestId,async signal=>{
      const snapshot=await readSqlActivity(registry,request,epoch,check,signal);
      check();
      if(signal?.aborted)throw Error('会话诊断已取消。');
      return {...snapshot,archive:activityArchives.record(request.connectionId,snapshot,epoch)};
    });
  });
  handle('sql:activityArchive', (event, request:unknown)=>{
    params.access.requireOwner(event);
    const epoch=params.access.epoch;
    params.access.requireOpen(epoch);
    return activityArchives.manage(request,epoch);
  });
  handle('sql:previewDml', (event,req:DmlPreviewRequest)=>{
    const epoch=params.access.epoch;
    return cancellable(event,req.requestId,signal=>previewDml(registry,req,{
      check:()=>{params.access.requireOpen(epoch);params.access.requireOwner(event);},
      approve:async (target,kind)=>{
        const win=getMainWindow();
        if (!win || win.isDestroyed()) return false;
        const result=await dialog.showMessageBox(win,{
          type:'warning',title:'生产环境 · 影响预览',
          message:kind==='INSERT'?'只读核对拟新增的输入？':'只读核对匹配范围？',
          detail:target+(kind==='INSERT'
            ? '\n仅读取表结构并在本地展示拟新增值。不检查唯一键冲突，不执行写入。'
            : '\n将统计匹配行并读取最多 20 行样本，可能扫描整张表。不会执行写入。'),
          buttons:['取消','只读预览'],defaultId:0,cancelId:0,noLink:true,
        });
        return result.response===1;
      },
      audit:entry=>{store.addHistory(entry);},
    },signal));
  });
  function compile(id:string,template:string,parameters?:SqlParameter[]) {
    if(parameters===undefined) return;
    const {config,adapter}=registry.getSession(id);
    if(!isSqlDb(config.type) || typeof adapter.capabilities?.['sql.bound-query']!=='function')
      throw Error('请安装支持原生参数绑定的连接器。');
    return bindParameters(template,config.type,parameters);
  }
  handle('sql:executeTransaction', (event,token:string,template:string,requestId:string,parameters?:SqlParameter[]) =>
    cancellable(event, requestId, signal => params.events.query('transaction',signal,async()=>{
      const source = transactions.source(event.sender, token);
      const bound=compile(source.session.config.id,template,parameters);
      const sql=bound?.sql??template;
      const protectedWrite=await reviewWrite(source.session.config.id,{database:source.database,action:'执行事务语句',sql});
      signal?.throwIfAborted();
      if(!source.unchanged()) throw Error('事务已变化，请重新核对。');
      const result = await transactions.execute(event.sender, token, sql, signal,protectedWrite,bound?.values)
        .catch(error=>{throw bound?Error('绑定语句未完成，请核对事务状态。'):error;});
      return params.snapshots.sources.query(source.session, source.database, bound?hideParameterDetails(result,template):result, source.active);
    })));
  async function runQuery(connectionId: string, template: string, database?: string, signal?: AbortSignal,
      parameters?:SqlParameter[],plan=false) {
    const session = registry.getSession(connectionId);
    const dialect=session.config.type;
    if(!isSqlDb(dialect)) throw new Error('请选择 SQL 连接。');
    const bound=compile(connectionId,template,parameters);
    const text=bound?.sql??template;
    const sql=plan?buildExplainStatement(text,dialect):text;
    await reviewWrite(connectionId,{database,action:'执行 SQL',sql});
    signal?.throwIfAborted();
    if (registry.getSession(connectionId)!==session) throw Error('连接已更换。');
    const adapter = registry.getSqlAdapter(connectionId);
    const proof=plan?undefined:await edits.capture(connectionId,sql,database,signal,bound?.values.length);
    signal?.throwIfAborted();
    if(registry.getSession(connectionId)!==session) throw Error('连接已更换。');
    const result = bound ? await adapter.capabilities!['sql.bound-query']!(sql,bound.values,database,signal)
      .catch(()=>{throw Error('参数化语句未完成，请核对执行结果。');}) : await adapter.executeQuery(sql, database, signal);
    // Check the driver's bound statement before replacing it with the user's template.
    const page=params.snapshots.sources.query(session,database,result,undefined,signal?.aborted?undefined:proof);
    return bound?hideParameterDetails(page,template):page;
  }
  handle('sql:executeQuery', (event,connectionId:string,sql:string,database?:string,requestId?:string,parameters?:SqlParameter[]) =>
    cancellable(event,requestId,signal=>params.events.query('editor',signal,()=>runQuery(connectionId,sql,database,signal,parameters))));
  handle('sql:explainQuery', (event,connectionId:string,sql:string,database?:string,requestId?:string,parameters?:SqlParameter[]) =>
    cancellable(event,requestId,signal=>params.events.query('explain',signal,()=>runQuery(connectionId,sql,database,signal,parameters,true))));

  handle('sql:applyMutations', async (_e, req: ApplyMutationsRequest) => {
    await reviewWrite(req.connectionId,{database:req.database,table:req.table,action:'提交表格变更'});
    return applyGridMutations(registry, req);
  });

  const designer=new DesignerPreviews(registry,reviewWrite);
  const deployments=new SchemaDeployments(registry,reviewWrite,async read=>{
    const win=getMainWindow();
    if (!win || win.isDestroyed()) return false;
    const result=await dialog.showSaveDialog(win,{title:'导出结构部署记录',defaultPath:'schema-deployment.json',
      filters:[{name:'JSON',extensions:['json']}]});
    if (result.canceled || !result.filePath) return false;
    if (!/\.json$/i.test(result.filePath)) throw Error('请选择 JSON 文件。');
    await publishFile(result.filePath,read());
    return true;
  });
  function ddlGuard(event:Electron.IpcMainInvokeEvent) {
    const epoch=params.access.epoch;
    return ()=>{params.access.requireOpen(epoch);params.access.requireOwner(event);};
  }
  handle('sql:schemaDeployment',(event,req:SchemaDeploymentRequest)=>
    deployments.run(event.sender,req,params.access.epoch,ddlGuard(event)));
  handle('sql:previewDDL',(event,req:DDLChangeRequest)=>
    designer.preview(event.sender,params.access.epoch,req,ddlGuard(event)));
  handle('sql:applyDDL',(event,token:string)=>
    designer.apply(event.sender,params.access.epoch,token,ddlGuard(event)));

  // ─── MongoDB Handlers ────────────────────────────────────────
  handle('mongo:getDatabases', async (_e, connectionId: string) => {
    return registry.getMongoAdapter(connectionId).getDatabases();
  });

  handle('mongo:findDocuments', async (_e, req: MongoFindRequest) => {
    return registry.getMongoAdapter(req.connectionId).findDocuments(req);
  });

  handle(
    'mongo:insertDocument',
    async (_e, connectionId: string, database: string, collection: string, docJson: string) => {
      return registry.getMongoAdapter(connectionId).insertDocument(database, collection, docJson);
    }
  );

  handle(
    'mongo:updateDocument',
    async (
      _e,
      connectionId: string,
      database: string,
      collection: string,
      idValue: unknown,
      docJson: string
    ) => {
      return registry
        .getMongoAdapter(connectionId)
        .updateDocument(database, collection, idValue, docJson);
    }
  );

  handle(
    'mongo:deleteDocument',
    async (_e, connectionId: string, database: string, collection: string, idValue: unknown) => {
      return registry.getMongoAdapter(connectionId).deleteDocument(database, collection, idValue);
    }
  );

  handle('mongo:executeCommand', async (_e, req: MongoCommandRequest) => {
    return registry.getMongoAdapter(req.connectionId).executeCommand(req);
  });

  // ─── Redis Handlers ──────────────────────────────────────────
  handle('redis:getDatabases', async (_e, connectionId: string) => {
    return registry.getRedisAdapter(connectionId).getDatabases();
  });

  handle('redis:scanKeys', async (_e, req: RedisScanRequest) => {
    return registry.getRedisAdapter(req.connectionId).scanKeys(req);
  });

  handle('redis:getKeyDetail', async (_e, connectionId: string, db: number, key: string) => {
    return registry.getRedisAdapter(connectionId).getKeyDetail(db, key);
  });

  handle(
    'redis:mutateKey',
    async (_e, connectionId: string, mutation: RedisMutationRequest) => {
      return registry.getRedisAdapter(connectionId).mutateKey(mutation);
    }
  );

  handle(
    'redis:executeCommand',
    async (_e, connectionId: string, db: number, commandLine: string) => {
      return registry.getRedisAdapter(connectionId).executeCommand(db, commandLine);
    }
  );

  handle(
    'redis:deleteByPattern',
    async (_e, connectionId: string, db: number, pattern: string) => {
      return registry.getRedisAdapter(connectionId).deleteByPattern(db, pattern);
    }
  );

  // ─── Elasticsearch Handlers ──────────────────────────────────
  handle('es:getIndices', async (_e, connectionId: string) => {
    return registry.getEsAdapter(connectionId).getIndices();
  });

  handle('es:search', async (_e, req: EsSearchRequest) => {
    return registry.getEsAdapter(req.connectionId).search(req);
  });

  handle(
    'es:indexDocument',
    async (_e, connectionId: string, index: string, docJson: string, id?: string) => {
      return registry.getEsAdapter(connectionId).indexDocument(index, docJson, id);
    }
  );

  handle('es:deleteDocument', async (_e, connectionId: string, index: string, id: string) => {
    return registry.getEsAdapter(connectionId).deleteDocument(index, id);
  });

  handle('es:executeRest', async (_e, req: EsRestRequest) => {
    return registry.getEsAdapter(req.connectionId).executeRest(req);
  });

  // ─── SSH PTY Shell & SFTP Handlers ───────────────────────────
  const shellOwnerMap = new Map<string, string>();

  handle('ssh:openShell', async (_e, connectionId: string, cols: number, rows: number) => {
    const adapter = registry.getSshAdapter(connectionId);
    const res = await adapter.openShell(
      cols,
      rows,
      (sessionId, data) => {
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send('ssh:shell:data', { sessionId, data });
        }
      },
      (sessionId, reason) => {
        shellOwnerMap.delete(sessionId);
        const win = getMainWindow();
        if (win && !win.isDestroyed()) {
          win.webContents.send('ssh:shell:closed', { sessionId, reason });
        }
      }
    );
    shellOwnerMap.set(res.sessionId, connectionId);
    return res;
  });

  handle('ssh:writeShell', (_e, sessionId: string, data: string) => {
    const connId = shellOwnerMap.get(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).writeShell(sessionId, data);
    } catch {
      // session already disconnected
    }
  });

  handle('ssh:resizeShell', (_e, sessionId: string, cols: number, rows: number) => {
    const connId = shellOwnerMap.get(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).resizeShell(sessionId, cols, rows);
    } catch {
      // ignore
    }
  });

  handle('ssh:closeShell', (_e, sessionId: string) => {
    const connId = shellOwnerMap.get(sessionId);
    shellOwnerMap.delete(sessionId);
    if (!connId) return;
    try {
      registry.getSshAdapter(connId).closeShell(sessionId);
    } catch {
      // ignore
    }
  });

  handle('ssh:execCommand', async (_e, connectionId: string, command: string) => {
    return registry.getSshAdapter(connectionId).execCommand(command);
  });

  handle('ssh:getServerInfo', async (_e, connectionId: string) => {
    return registry.getSshAdapter(connectionId).getServerInfo();
  });

  handle('sftp:listDir', async (_e, connectionId: string, remotePath?: string) => {
    return registry.getSshAdapter(connectionId).listDir(remotePath);
  });

  handle('sftp:readFile', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).readFile(remotePath);
  });

  handle(
    'sftp:writeFile',
    async (_e, connectionId: string, remotePath: string, content: string) => {
      return registry.getSshAdapter(connectionId).writeFile(remotePath, content);
    }
  );

  handle('sftp:mkdir', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).mkdir(remotePath);
  });

  handle('sftp:createFile', async (_e, connectionId: string, remotePath: string) => {
    return registry.getSshAdapter(connectionId).createFile(remotePath);
  });

  handle(
    'sftp:rename',
    async (_e, connectionId: string, oldPath: string, newPath: string) => {
      return registry.getSshAdapter(connectionId).rename(oldPath, newPath);
    }
  );

  handle(
    'sftp:deleteEntry',
    async (_e, connectionId: string, remotePath: string, isDirectory: boolean) => {
      return registry.getSshAdapter(connectionId).deleteEntry(remotePath, isDirectory);
    }
  );

  handle(
    'sftp:chmod',
    async (_e, connectionId: string, remotePath: string, modeOctal: string) => {
      return registry.getSshAdapter(connectionId).chmod(remotePath, modeOctal);
    }
  );

  handle(
    'sftp:uploadFiles',
    async (_e, connectionId: string, remoteDir: string, localPaths?: string[]) => {
      try {
        let paths = localPaths;
        if (!paths || paths.length === 0) {
          const win = getMainWindow();
          const opts = {
            title: `上传文件至 ${remoteDir}`,
            properties: ['openFile' as const, 'multiSelections' as const],
          };
          const res = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts);
          if (res.canceled || res.filePaths.length === 0) {
            return { success: false, canceled: true, uploaded: 0 };
          }
          paths = res.filePaths;
        }

        const adapter = registry.getSshAdapter(connectionId);
        let uploaded = 0;
        for (const lp of paths) {
          if (!fs.existsSync(lp) || fs.statSync(lp).isDirectory()) continue;
          await adapter.uploadFile(lp, remoteDir, (ev) => {
            const win = getMainWindow();
            if (win && !win.isDestroyed()) {
              win.webContents.send('sftp:progress', ev);
            }
          });
          uploaded++;
        }
        return { success: true, uploaded };
      } catch (err) {
        return {
          success: false,
          uploaded: 0,
          error: err instanceof Error ? err.message : String(err),
        };
      }
    }
  );

  handle('sftp:downloadFile', async (_e, connectionId: string, remotePath: string) => {
    try {
      const win = getMainWindow();
      const baseName = remotePath.split('/').pop() || 'download';
      const opts = {
        title: `下载 ${baseName}`,
        defaultPath: baseName,
      };
      const res = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts);
      if (res.canceled || !res.filePath) {
        return { success: false, canceled: true };
      }

      const adapter = registry.getSshAdapter(connectionId);
      await adapter.downloadFile(remotePath, res.filePath, (ev) => {
        const w = getMainWindow();
        if (w && !w.isDestroyed()) {
          w.webContents.send('sftp:progress', ev);
        }
      });
      return { success: true, localPath: res.filePath };
    } catch (err) {
      return {
        success: false,
        error: err instanceof Error ? err.message : String(err),
      };
    }
  });

  // ─── Data Import / Export ────────────────────────────────────
  const jobs=new IoJobs(params.events);
  const comparisons = new LargeComparisons(registry, async format => {
    const win = getMainWindow();
    if (!win || win.isDestroyed()) throw new ComparisonError('请返回主窗口导出。');
    const label = format === 'json' ? 'JSON' : 'Excel';
    const result = await dialog.showSaveDialog(win, {
      title: '导出含原始行值的差异 ' + label, defaultPath: 'table-differences.' + format,
      filters: [{ name: label, extensions: [format] }],
    });
    return result.canceled ? undefined : result.filePath;
  },(target,counts)=>reviewWrite(target.connectionId,{
    database:target.database,table:[target.schema,target.table].filter(Boolean).join('.'),
    action:counts.delete?'删除右方独有记录 · '+counts.delete+' 行':'同步所选差异 · 新增 '+counts.insert+' 行，更新 '+counts.update+' 行',
  }), async (left,right,keys,purpose)=>{
    const owner=getMainWindow();
    if (!owner || owner.isDestroyed()) return false;
    const describe=(t:typeof left)=>[registry.getSession(t.connectionId).config.name,t.database,t.schema,t.table]
      .filter(Boolean).join(' / ').replace(/[\x00-\x1f\x7f]/g,' ');
    const answer=await dialog.showMessageBox(owner,{
      type:'warning',title:purpose==='delete'?'核验所选删除范围':'跨连接匹配键核验',
      message:purpose==='delete'?'允许将右方选中记录的主键发送到左方数据库？':'允许把未配对的匹配键发送到另一端数据库？',
      detail:[describe(left),describe(right),'匹配列 '+keys.join('、').replace(/[\x00-\x1f\x7f]/g,' '),
        purpose==='delete'?'仅用于本次预览和提交时确认左方仍缺少这些主键。数据库日志可能记录这些键值。':
          '仅用于本次对比，双向检查排序规则与隐式转换冲突。数据库日志可能记录这些键值。'].join('\n'),
      buttons:['取消','允许本次核验'],defaultId:0,cancelId:0,noLink:true,
    });
    return answer.response===1 && !owner.isDestroyed() && owner===getMainWindow();
  });
  handle('io:compareRows', async (event, req: LargeComparisonRequest): Promise<LargeComparisonResult> => {
    const epoch = params.access.epoch;
    try {
      return await jobs.run(event.sender, req.requestId, job => comparisons.run(event.sender, req, job, () => {
        params.access.requireOpen(epoch);
        params.access.requireOwner(event);
      }));
    } catch (error) {
      if (error instanceof Error && error.name === 'AbortError') return { kind: 'canceled' };
      return { kind: 'error', message: error instanceof ComparisonError ? error.message :
        '全表对比或导出未完成，请核对连接、读取权限和临时磁盘空间。' };
    }
  });
  const approveTransfer:import('../io/transfer').ApproveTransfer=async (target,mode,counts,atomic)=>{
    const method={append:'严格追加',skip:'跳过已有主键',update:'仅更新已有行',upsert:'新增或更新'}[mode];
    const table=target.schema ? target.schema+'.'+target.table : target.table;
    await reviewWrite(target.connectionId,{database:target.database,table,
      action:(atomic?'整批事务 · 核准本表':'传输并写入目标表')+' · '+method+' · 新增 '+counts.insert+' 行，更新 '+counts.update+' 行'});
  };
  const recoveries=new TransferRecoveries(store,registry);
  const sameSqliteFile=(left:string,right:string)=>{
    const a=store.getConnectionById(left)?.filePath,b=store.getConnectionById(right)?.filePath;
    if (!a || !b) throw Error();
    if (a===':memory:' || b===':memory:') return false;
    const source=fs.statSync(a,{bigint:true}),target=fs.statSync(b,{bigint:true});
    return source.dev===target.dev && source.ino===target.ino;
  };
  const replacements=new TableReplacements(registry,async(target,before,after)=>{
    const table=target.schema ? target.schema+'.'+target.table : target.table;
    await reviewWrite(target.connectionId,{database:target.database,table,
      action:'覆盖整表 · 删除全部 '+before+' 行，重新写入 '+after+' 行'});
  },sameSqliteFile);
  handle('io:replaceTable',async (event,req:ReplaceRequest):Promise<ReplaceResult>=>{
    const epoch=params.access.epoch;
    try {
      return await jobs.run(event.sender,req.requestId,job=>replacements.run(event.sender,req,job,()=>{
        params.access.requireOpen(epoch);
        params.access.requireOwner(event);
      },epoch));
    } catch {
      return req?.action==='apply'?{kind:'error',unknown:true,message:'无法确认覆盖结果，请先回查目标表。'}:
        {kind:'error',message:'无法完成覆盖审阅，请重新预览。'};
    }
  });
  handle('io:transferRecovery',(_event,req:TransferRecoveryRequest)=>{
    try {return recoveries.manage(req);}
    catch {throw Error('无法操作传输记录，请核对两端连接和记录状态。');}
  });
  const batches=new TransferBatches(registry,approveTransfer,(owner,token,items)=>
    deployments.createdTransfer(owner,()=>params.access.epoch,token,items),recoveries,()=>params.access.epoch,sameSqliteFile);
  const transfers=new TableTransfers(registry,(owner,proof)=>batches.recordSingle(owner,proof),approveTransfer);
  handle('io:transferBatch',async (event,req:TransferBatchRequest):Promise<TransferBatchResult>=>{
    const epoch=params.access.epoch;
    try {
      return await jobs.run(event.sender,req.requestId,job=>batches.run(event.sender,req,job,()=>{
        params.access.requireOpen(epoch);
        params.access.requireOwner(event);
      }));
    } catch (error) {
      return {kind:'error',message:error instanceof Error && error.name==='AbortError'
        ? '已停止预检。' : error instanceof Error ? error.message : '批次未完成，请核对目标表。'};
    }
  });
  handle('io:exportTransferReport',async (event,token:string)=>{
    const epoch=params.access.epoch;
    const win=getMainWindow();
    if (!win || win.isDestroyed()) throw Error('请返回主窗口导出。');
    batches.exportJson(event.sender,token);
    const result=await dialog.showSaveDialog(win,{title:'导出传输校验记录',defaultPath:'transfer-checks.json',
      filters:[{name:'JSON',extensions:['json']}]});
    if (result.canceled || !result.filePath) return false;
    if (!/\.json$/i.test(result.filePath)) throw Error('请选择 JSON 文件。');
    params.access.requireOpen(epoch);
    params.access.requireOwner(event);
    await publishFile(result.filePath,batches.exportJson(event.sender,token));
    return true;
  });
  handle('io:cancelJob',(event,id:string)=>jobs.cancel(event.sender,id));
  handle('io:transferData',async (event,req:TransferRequest):Promise<TransferResult>=>{
    const epoch=params.access.epoch;
    try {
      return await jobs.run(event.sender,req.requestId,job=>transfers.run(event.sender,req,{
        signal:job.signal,progress(phase,rows,total) {
          params.access.requireOpen(epoch);
          params.access.requireOwner(event);
          job.progress(phase,rows,total);
        }
      }));
    } catch (error) {
      if (error instanceof Error && error.name==='AbortError') return {success:false,canceled:true};
      return {success:false,error:error instanceof Error ? error.message : '传输失败。'};
    }
  });
  handle('io:exportData', async (event, req: ExportRequest, requestId:string): Promise<ExportResult> => {
    try {
      return await jobs.run<ExportResult>(event.sender,requestId,async job=>{
        const epoch=params.access.epoch;
        const win = getMainWindow();
        const ext = req.format;
        const defaultName = `${req.tableOrCollection}.${ext}`;
        const filters = [
          { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
          { name: 'All Files', extensions: ['*'] },
        ];
        const saveRes = win
          ? await dialog.showSaveDialog(win, {
              title: `导出 ${req.tableOrCollection} 为 ${ext.toUpperCase()}`,
              defaultPath: defaultName,
              filters,
            })
          : await dialog.showSaveDialog({
              title: `导出 ${req.tableOrCollection} 为 ${ext.toUpperCase()}`,
              defaultPath: defaultName,
              filters,
            });

        if (saveRes.canceled || !saveRes.filePath) {
          return { success: false, canceled: true };
        }

        params.access.requireOpen(epoch);
        job.signal.throwIfAborted();
        const { rowCount } = await exportDatasetToFile(saveRes.filePath, req, registry, job);
        return { success: true, filePath: saveRes.filePath, rowCount };
      });
    } catch (err) {
      if (err instanceof Error && err.name==='AbortError') return {success:false,canceled:true};
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  const csvImports=new CsvImports(registry,async multiple=>{
    const win=getMainWindow();
    if(!win || win.isDestroyed()) throw Error('窗口已关闭。');
    const result=await dialog.showOpenDialog(win,{title:'选择大文件 CSV',
      properties:multiple?['openFile','multiSelections','dontAddToRecent']:['openFile','dontAddToRecent'],
      filters:[{name:'CSV',extensions:['csv']}]});
    return result.canceled?undefined:result.filePaths;
  },async(target,total,mode)=>{
    await reviewWrite(target.connectionId,{database:target.database,table:[target.schema,target.table].filter(Boolean).join('.'),
      action:(mode==='update'?'CSV 更新已有记录':'CSV 严格追加')+' · '+total+' 行',
      unscoped:registry.getSession(target.connectionId).config.type==='sqlite'});
  },async()=>{
    const win=getMainWindow();
    if(!win || win.isDestroyed()) throw Error('窗口已关闭。');
    const result=await dialog.showSaveDialog(win,{title:'导出 CSV 核对结果',defaultPath:'CSV 核对报告.xlsx',
      filters:[{name:'Excel',extensions:['xlsx']}],properties:['dontAddToRecent','showOverwriteConfirmation']});
    return result.canceled?undefined:result.filePath;
  },store);
  powerMonitor.on('lock-screen',()=>csvImports.clear());
  powerMonitor.on('suspend',()=>csvImports.clear());
  app.on('before-quit',()=>csvImports.clear());
  handle('io:importCsvStream',async(event,req:CsvStreamRequest):Promise<ImportResult>=>{
    const epoch=params.access.epoch;
    try {
      return await jobs.run(event.sender,req.requestId,job=>csvImports.run(event.sender,req,job,epoch,()=>{
        params.access.requireOpen(epoch);
        params.access.requireOwner(event);
      }));
    } catch {
      return {success:false,error:'无法启动导入，请检查当前任务与连接状态。'};
    }
  });
  handle('io:importData', async (event, req: ImportRequest): Promise<ImportResult> => {
    const epoch = params.access.epoch;
    try {
      if(req.action==='apply') {
        await reviewWrite(req.connectionId,{database:req.database,table:req.tableOrCollection,
          action:'导入数据',unscoped:req.format==='sql'});
      }
      return await handleImportRequest(req, registry, async () => {
        const win = getMainWindow();
        const ext = req.format;
        const openRes = win
          ? await dialog.showOpenDialog(win, {
              title: `选择要导入的 ${ext.toUpperCase()} 文件`,
              properties: ['openFile'],
              filters: [
                { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
                { name: 'All Files', extensions: ['*'] },
              ],
            })
          : await dialog.showOpenDialog({
              title: `选择要导入的 ${ext.toUpperCase()} 文件`,
              properties: ['openFile'],
              filters: [
                { name: `${ext.toUpperCase()} Files`, extensions: [ext] },
                { name: 'All Files', extensions: ['*'] },
              ],
            });
        return openRes.canceled ? undefined : openRes.filePaths[0];
      }, {
        check: () => {
          params.access.requireOpen(epoch);
          params.access.requireOwner(event);
        },
        approve: async (total, cells, match) => {
          await reviewWrite(req.connectionId, { database: req.database,
            table: [req.schema, req.tableOrCollection].filter(Boolean).join('.'), unscoped: req.dbType === 'sqlite',
            action: '按' + (match.kind === 'unique' ? '业务键' : '主键') + '更新 · ' + total + ' 行 · ' + cells + ' 个单元格' });
        },
      });
    } catch (err) {
      if (err instanceof ProductionDeclined) return { success: false, canceled: true };
      return { success: false, error: err instanceof Error ? err.message : String(err) };
    }
  });

  return (id:string, revision:string) => {
    const session=registry.getSession(id);
    if (session.config.type==='mysql'||session.config.type==='postgresql') activityArchives.bind(session,revision);
  };
}
