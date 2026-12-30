import { BinlogTab } from './components/tools/BinlogTab';
import { ElasticsearchIndexTab } from './components/workbench/ElasticsearchIndexTab';
import { ErDiagramTab } from './components/workbench/ErDiagramTab';
import { MongoCollectionTab } from './components/workbench/MongoCollectionTab';
import { RedisBrowserTab } from './components/workbench/RedisBrowserTab';
import { SftpBrowserTab } from './components/workbench/SftpBrowserTab';
import { SqlQueryTab } from './components/workbench/SqlQueryTab';
import { SshSftpSplitTab } from './components/workbench/SshSftpSplitTab';
import { SshTerminalTab } from './components/workbench/SshTerminalTab';
import { TableDataTab } from './components/workbench/TableDataTab';
import { TableDesignerTab } from './components/workbench/TableDesignerTab';
import { TerminalTab } from './components/workbench/TerminalTab';
import type { WorkspaceTab } from '@host/src/shared/types/workspace';

export function DataTab({tab}:{tab:WorkspaceTab}){
  return <>
    {tab.kind === 'binlog' && <BinlogTab tab={tab} />}
    {tab.kind === 'sql-query' && <SqlQueryTab tab={tab} />}
    {tab.kind === 'sql-table' && <TableDataTab tab={tab} />}
    {tab.kind === 'sql-designer' && <TableDesignerTab tab={tab} />}
    {tab.kind === 'er-diagram' && <ErDiagramTab tab={tab} />}
    {tab.kind === 'mongo-collection' && <MongoCollectionTab tab={tab} />}
    {tab.kind === 'redis-browser' && <RedisBrowserTab tab={tab} />}
    {tab.kind === 'es-index' && <ElasticsearchIndexTab tab={tab} />}
    {tab.kind === 'ssh-terminal' && <SshTerminalTab tab={tab} />}
    {tab.kind === 'sftp-browser' && <SftpBrowserTab tab={tab} />}
    {tab.kind === 'ssh-sftp' && <SshSftpSplitTab tab={tab} />}
    {tab.kind === 'terminal' && <TerminalTab tab={tab} />}
  </>;
}
