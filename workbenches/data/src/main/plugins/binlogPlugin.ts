import { requireAppVersion } from '@host/src/shared/utils/pluginCompatibility';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';
import { checkBinlog, listBinlogs, readBinlog, scanBinlog } from '../tools/binlog';
import type { LocalToolStore } from '@host/src/main/tools/localTools';
import { matchesFilter, type LocalTool } from '@host/src/shared/types/localTools';
import type { BinlogCheck, BinlogRequest, BinlogScanProgress, BinlogScanRequest } from '@host/src/shared/types/binlog';
import { identity } from '@host/src/main/plugins/extensionGrants';
import { BinlogEvidence } from '../tools/binlogEvidence';

type ToolRef = Pick<LocalTool,'id'|'version'>;

/** A filter reads only its selected events. Script analyzers read their page through ScriptHost. */
export class BinlogPlugin {
  private readonly scans = new Map<string,AbortController>();
  constructor(private registry: ConnectionRegistry, private packages: Pick<LocalToolStore,'list'|'scriptSource'> & {
    authorize?: (installation:LocalTool)=>Promise<void>;
    isBlocked?: (installation:LocalTool)=>boolean;
  }) {}

  private access(ref:ToolRef, allowAnalyzer:boolean) {
    const resolve = () => {
      const tool = this.packages.list().find(item=>item.id===ref?.id);
      if (!tool?.enabled || tool.connector || tool.version!==ref?.version ||
          (tool.script ? !allowAnalyzer || tool.script!=='mysql-binlog' : !Object.keys(tool.filter).length)) {
        throw new Error('请指定已安装的 Binlog 工具，工具可能已停用、更新或卸载。');
      }
      requireAppVersion(tool.minAppVersion);
      return tool;
    };
    const initial = resolve();
    // A stale installation index cannot grant access without the actual analyzer archive.
    // Verify its snapshot once per operation. The permission check below remains live on every page.
    if (initial.script) this.packages.scriptSource(initial);
    const check = async () => {
      if(this.packages.authorize)await this.packages.authorize(initial);
      const current = resolve();
      if (this.packages.isBlocked?.(current) || identity(current)!==identity(initial) ||
          current.script!==initial.script || JSON.stringify(current.filter)!==JSON.stringify(initial.filter)) {
        throw new Error('工具已更换或停用，请重新打开。');
      }
    };
    return {tool:initial,check};
  }

  async check(id: string, ref: ToolRef): Promise<BinlogCheck> {
    try {
      const {check} = this.access(ref,true);
      return await checkBinlog(this.registry, id, check);
    } catch {
      return {ok:false, stage:'capability', reason:'无法验证 Binlog 工具的可用性',
        hint:'请在扩展中心检查工具版本、启用状态及安装包，然后重新打开工具。'};
    }
  }

  async files(id: string, ref:ToolRef) {
    const {check} = this.access(ref,true);
    return listBinlogs(this.registry, id, check);
  }

  async read(request: BinlogRequest, ref: ToolRef) {
    const {tool,check} = this.access(ref,false);
    const page = await readBinlog(this.registry, request, check);
    const coveredUntil = page.nextPosition ?? Math.max(request.position,...page.events.map(e=>e.endPosition));
    return {...page, coveredUntil, scanned:page.events.length, events:page.events.filter(event=>matchesFilter(event,tool.filter))};
  }

  async scan(request:BinlogScanRequest, ref:ToolRef, progress:(value:BinlogScanProgress)=>void=()=>{}) {
    const {tool,check} = this.access(ref,true);
    const id = request?.requestId;
    if (typeof id !== 'string' || !/^[A-Za-z0-9_-]{1,80}$/.test(id)) throw new Error('扫描标识无效。');
    if (this.scans.has(id) || this.scans.size >= 2) throw new Error('已有扫描运行，请等待或取消。');
    const controller = new AbortController();
    this.scans.set(id,controller);
    try {
      // The connector scans its own session. No guest script receives a range or raw Info text.
      const evidence = new BinlogEvidence(request.position, request.endPosition);
      const report = await scanBinlog(this.registry,request,check,{
        signal:controller.signal, progress,
        matches:event=>{
          const matched = tool.script === 'mysql-binlog' || matchesFilter(event,tool.filter);
          evidence.observe(event, matched);
          return matched;
        },
      });
      return evidence.finish(report);
    } finally { this.scans.delete(id); }
  }

  cancel(id:string) { this.scans.get(id)?.abort(); }
  cancelAll() { for (const controller of this.scans.values()) controller.abort(); }
}
