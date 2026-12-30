import { ipcRenderer, type IpcRendererEvent } from 'electron';
import type { NexusApi } from '@host/src/shared/types/ipc';
import type { BinlogScanProgress } from '@host/src/shared/types/binlog';
import type { SftpTransferProgress, SshShellClosedEvent, SshShellDataEvent } from '@host/src/shared/types/ssh';

export const toolCommands: Pick<NexusApi['tools'],'checkBinlog'|'readBinlog'|'scanBinlog'|'cancelBinlogScan'|'onBinlogProgress'|'exportBinlogReport'|'openLocalBinlog'|'pageLocalBinlog'|'closeLocalBinlog'|'exportLocalBinlog'|'cancelLocalBinlog'> = {
  checkBinlog: (id, tool) => ipcRenderer.invoke('binlog:check', id, tool),
  readBinlog: (request, tool) => ipcRenderer.invoke('binlog:read', request, tool),
  scanBinlog: (request, tool) => ipcRenderer.invoke('binlog:scan', request, tool),
  cancelBinlogScan: id => ipcRenderer.invoke('binlog:cancel', id),
  onBinlogProgress: listener => {
    const handler = (_event:IpcRendererEvent, value:BinlogScanProgress) => listener(value);
    ipcRenderer.on('binlog:progress',handler);
    return () => { ipcRenderer.removeListener('binlog:progress',handler); };
  },
  exportBinlogReport: report => ipcRenderer.invoke('binlog:export', report),
  openLocalBinlog: id => ipcRenderer.invoke('binlog:local', id),
  pageLocalBinlog: (id, token, firstRow) => ipcRenderer.invoke('binlog:localPage', id, token, firstRow),
  closeLocalBinlog: token => ipcRenderer.invoke('binlog:localClose', token),
  exportLocalBinlog: token => ipcRenderer.invoke('binlog:localExport', token),
  cancelLocalBinlog: id => ipcRenderer.invoke('binlog:localCancel', id),
};

export const workbenchCommands: Pick<NexusApi,'sql'|'mongo'|'redis'|'es'|'ssh'|'sftp'|'io'> = {
  sql: {
    slowLog: request => ipcRenderer.invoke('sql:slowLog',request),
    onSlowLogProgress: listener => {
      const receive = (_event: IpcRendererEvent, value: import('@host/src/shared/types/slowLog').SlowLogProgress) => listener(value);
      ipcRenderer.on('sql:slowLogProgress',receive);
      return () => { ipcRenderer.removeListener('sql:slowLogProgress',receive); };
    },
    activity: req => ipcRenderer.invoke('sql:activity', req),
    activityArchive: req => ipcRenderer.invoke('sql:activityArchive', req),
    previewDml: req => ipcRenderer.invoke('sql:previewDml',req),
    prepareQueryEdit: (source,row) => ipcRenderer.invoke('sql:prepareQueryEdit',source,row),
    applyQueryEdit: req => ipcRenderer.invoke('sql:applyQueryEdit',req),
    openScript: () => ipcRenderer.invoke('sql:openScript'),
    saveScript: (id,text) => ipcRenderer.invoke('sql:saveScript',id,text),
    releaseScript: id => ipcRenderer.invoke('sql:releaseScript',id),
    objectPins: (request) => ipcRenderer.invoke('sql:objectPins', request),
    getSchemaTree: (connectionId) => ipcRenderer.invoke('sql:getSchemaTree', connectionId),
    catalog: (req) => ipcRenderer.invoke('sql:catalog', req),
    getTableStructure: (connectionId, database, table, schema) =>
      ipcRenderer.invoke('sql:getTableStructure', connectionId, database, table, schema),
    getTableData: (req) => ipcRenderer.invoke('sql:getTableData', req),
    explainQuery: (connectionId, sql, database, requestId,params) =>
      ipcRenderer.invoke('sql:explainQuery', connectionId, sql, database, requestId,params),
    executeQuery: (connectionId, sql, database,requestId,params) =>
      ipcRenderer.invoke('sql:executeQuery', connectionId, sql, database,requestId,params),
    cancelQuery: id=>ipcRenderer.invoke('sql:cancelQuery',id),
    executionOptions: id => ipcRenderer.invoke('sql:executionOptions',id),
    openTemporaryWrite: request=>ipcRenderer.invoke('sql:openTemporaryWrite',request),
    revokeTemporaryWrite: token=>ipcRenderer.invoke('sql:revokeTemporaryWrite',token),
    executeTemporaryWrite: ({requestId,...request})=>ipcRenderer.invoke('sql:executeTemporaryWrite',requestId,request),
    onTemporaryWriteCleared: listener=>{
      const notify=()=>listener();
      ipcRenderer.on('sql:temporaryWriteCleared',notify);
      return ()=>{ipcRenderer.removeListener('sql:temporaryWriteCleared',notify);};
    },
    beginTransaction: (tab,id,db) => ipcRenderer.invoke('sql:beginTransaction',tab,id,db),
    transactionActive: token => ipcRenderer.invoke('sql:transactionActive',token),
    finishTransaction: (token,commit) => ipcRenderer.invoke('sql:finishTransaction',token,commit),
    executeTransaction: (token,sql,requestId,params) => ipcRenderer.invoke('sql:executeTransaction',token,sql,requestId,params),
    applyMutations: (req) => ipcRenderer.invoke('sql:applyMutations', req),
    schemaDeployment: (req) => ipcRenderer.invoke('sql:schemaDeployment', req),
    previewDDL: (req) => ipcRenderer.invoke('sql:previewDDL', req),
    applyDDL: (token) => ipcRenderer.invoke('sql:applyDDL', token),
  },
  mongo: {
    getDatabases: (connectionId) => ipcRenderer.invoke('mongo:getDatabases', connectionId),
    findDocuments: (req) => ipcRenderer.invoke('mongo:findDocuments', req),
    insertDocument: (connectionId, database, collection, docJson) =>
      ipcRenderer.invoke('mongo:insertDocument', connectionId, database, collection, docJson),
    updateDocument: (connectionId, database, collection, idValue, docJson) =>
      ipcRenderer.invoke(
        'mongo:updateDocument',
        connectionId,
        database,
        collection,
        idValue,
        docJson
      ),
    deleteDocument: (connectionId, database, collection, idValue) =>
      ipcRenderer.invoke('mongo:deleteDocument', connectionId, database, collection, idValue),
    executeCommand: (req) => ipcRenderer.invoke('mongo:executeCommand', req),
  },
  redis: {
    getDatabases: (connectionId) => ipcRenderer.invoke('redis:getDatabases', connectionId),
    scanKeys: (req) => ipcRenderer.invoke('redis:scanKeys', req),
    getKeyDetail: (connectionId, db, key) =>
      ipcRenderer.invoke('redis:getKeyDetail', connectionId, db, key),
    mutateKey: (connectionId, mutation) =>
      ipcRenderer.invoke('redis:mutateKey', connectionId, mutation),
    executeCommand: (connectionId, db, commandLine) =>
      ipcRenderer.invoke('redis:executeCommand', connectionId, db, commandLine),
    deleteByPattern: (connectionId, db, pattern) =>
      ipcRenderer.invoke('redis:deleteByPattern', connectionId, db, pattern),
  },
  es: {
    getIndices: (connectionId) => ipcRenderer.invoke('es:getIndices', connectionId),
    search: (req) => ipcRenderer.invoke('es:search', req),
    indexDocument: (connectionId, index, docJson, id) =>
      ipcRenderer.invoke('es:indexDocument', connectionId, index, docJson, id),
    deleteDocument: (connectionId, index, id) =>
      ipcRenderer.invoke('es:deleteDocument', connectionId, index, id),
    executeRest: (req) => ipcRenderer.invoke('es:executeRest', req),
  },
  ssh: {
    openShell: (connectionId, cols, rows) =>
      ipcRenderer.invoke('ssh:openShell', connectionId, cols, rows),
    writeShell: (sessionId, data) => ipcRenderer.invoke('ssh:writeShell', sessionId, data),
    resizeShell: (sessionId, cols, rows) =>
      ipcRenderer.invoke('ssh:resizeShell', sessionId, cols, rows),
    closeShell: (sessionId) => ipcRenderer.invoke('ssh:closeShell', sessionId),
    execCommand: (connectionId, command) =>
      ipcRenderer.invoke('ssh:execCommand', connectionId, command),
    getServerInfo: (connectionId) => ipcRenderer.invoke('ssh:getServerInfo', connectionId),
    onShellData: (listener) => {
      const wrapped = (_e: IpcRendererEvent, ev: SshShellDataEvent) => listener(ev);
      ipcRenderer.on('ssh:shell:data', wrapped);
      return () => ipcRenderer.removeListener('ssh:shell:data', wrapped);
    },
    onShellClosed: (listener) => {
      const wrapped = (_e: IpcRendererEvent, ev: SshShellClosedEvent) => listener(ev);
      ipcRenderer.on('ssh:shell:closed', wrapped);
      return () => ipcRenderer.removeListener('ssh:shell:closed', wrapped);
    },
  },
  sftp: {
    listDir: (connectionId, remotePath) =>
      ipcRenderer.invoke('sftp:listDir', connectionId, remotePath),
    readFile: (connectionId, remotePath) =>
      ipcRenderer.invoke('sftp:readFile', connectionId, remotePath),
    writeFile: (connectionId, remotePath, content) =>
      ipcRenderer.invoke('sftp:writeFile', connectionId, remotePath, content),
    mkdir: (connectionId, remotePath) => ipcRenderer.invoke('sftp:mkdir', connectionId, remotePath),
    createFile: (connectionId, remotePath) =>
      ipcRenderer.invoke('sftp:createFile', connectionId, remotePath),
    rename: (connectionId, oldPath, newPath) =>
      ipcRenderer.invoke('sftp:rename', connectionId, oldPath, newPath),
    deleteEntry: (connectionId, remotePath, isDirectory) =>
      ipcRenderer.invoke('sftp:deleteEntry', connectionId, remotePath, isDirectory),
    chmod: (connectionId, remotePath, modeOctal) =>
      ipcRenderer.invoke('sftp:chmod', connectionId, remotePath, modeOctal),
    uploadFiles: (connectionId, remoteDir, localPaths) =>
      ipcRenderer.invoke('sftp:uploadFiles', connectionId, remoteDir, localPaths),
    downloadFile: (connectionId, remotePath) =>
      ipcRenderer.invoke('sftp:downloadFile', connectionId, remotePath),
    onProgress: (listener) => {
      const wrapped = (_e: IpcRendererEvent, ev: SftpTransferProgress) => listener(ev);
      ipcRenderer.on('sftp:progress', wrapped);
      return () => ipcRenderer.removeListener('sftp:progress', wrapped);
    },
  },
  io: {
    exportData: (req, id) => ipcRenderer.invoke('io:exportData', req, id),
    transferData: (req) => ipcRenderer.invoke('io:transferData',req),
    transferBatch: req => ipcRenderer.invoke('io:transferBatch',req),
    transferRecovery: req => ipcRenderer.invoke('io:transferRecovery',req),
    replaceTable: req => ipcRenderer.invoke('io:replaceTable',req),
    compareRows: req => ipcRenderer.invoke('io:compareRows', req),
    exportTransferReport: token => ipcRenderer.invoke('io:exportTransferReport',token),
    cancelJob: id => ipcRenderer.invoke('io:cancelJob',id),
    onProgress: listener => {
      const receive = (_: IpcRendererEvent, event: import('@host/src/shared/types/transfer').IoProgress) => listener(event);
      ipcRenderer.on('io:progress',receive);
      return () => { ipcRenderer.removeListener('io:progress',receive); };
    },
    importData: (req) => ipcRenderer.invoke('io:importData', req),
    importCsvStream: req => ipcRenderer.invoke('io:importCsvStream', req),
  },
};
