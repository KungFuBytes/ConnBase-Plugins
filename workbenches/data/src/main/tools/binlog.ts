import {
  BINLOG_READER, type BinlogAccess, type BinlogReader, type BinlogRequest, type BinlogScanAccess,
  type BinlogProbeError, type BinlogScanRequest,
} from '@host/sdk/binlog';
import type { BinlogCheck } from '@host/src/shared/types/binlog';
import type { ConnectionRegistry } from '@host/src/main/drivers/registry';

type Check = () => Promise<void>;

class BindingError extends Error {
  constructor(readonly stage: 'connection' | 'capability', message: string) { super(message); }
}

function readerCapability(value: unknown): value is BinlogReader {
  const reader = value as Partial<BinlogReader> | undefined;
  return !!reader && typeof reader.probe === 'function' && typeof reader.list === 'function' && typeof reader.read === 'function'
    && typeof reader.scan === 'function';
}

/** Pin the exact connection across permission checks and every asynchronous driver call. */
async function withReader<T>(
  registry: ConnectionRegistry,
  id: string,
  check: Check | undefined,
  run: (reader: BinlogReader, access: BinlogAccess) => Promise<T>,
): Promise<T> {
  if (typeof id !== 'string' || !id.trim()) throw new BindingError('connection', '请选择连接。');
  const disconnected = '连接已断开或已切换，请重新连接后刷新日志列表。';
  const current = () => {
    try { return registry.getSession(id); }
    catch { return undefined; }
  };
  // Snapshot before checking permissions. Keep the session's existence private on revocation.
  const session = current();
  const driver = session?.driver;
  const adapter = session?.adapter;
  const reader = adapter?.capabilities?.[BINLOG_READER];
  if (check) await check();
  if (!session || !adapter || session.state.status !== 'connected') throw new BindingError('connection', disconnected);
  // Both Binlog tool permissions are scoped to the mysql target in the manifest.
  const declared = () => driver?.driver === 'mysql' && driver.profile.capabilities.includes(BINLOG_READER);
  if (!declared() || !readerCapability(reader)) throw new BindingError('capability', '当前连接器不提供所需的 MySQL Binlog 读取能力。');
  const assertCurrent = () => {
    const next = current();
    if (next !== session || next.state.status !== 'connected' || next.driver !== driver || !declared() || next.adapter !== adapter ||
        next.adapter.capabilities?.[BINLOG_READER] !== reader) throw new BindingError('connection', disconnected);
  };
  const authorize = async () => {
    assertCurrent();
    if (check) await check();
    assertCurrent();
  };
  assertCurrent();
  const result = await run(reader, {assertCurrent, authorize});
  await authorize();
  return result;
}

type Failure = Extract<BinlogCheck, {ok:false}>;
const guidance: Record<BinlogProbeError, [Failure['stage'], string, string]> = {
  connection: ['connection', 'MySQL 连接已断开或已切换', '请重新连接后再检测。'],
  authentication: ['connection', 'MySQL 身份验证失败', '请编辑连接，核对账号和认证信息后重新连接。'],
  timeout: ['connection', '检测 MySQL 连接超时', '请检查网络及实例状态后重试。'],
  disabled: ['logging', '该实例未开启二进制日志', '请联系管理员确认 log_bin 配置，或切换到已开启日志的实例。'],
  empty: ['logging', '当前没有可读取的日志事件', '请等待实例生成二进制日志后重试，或切换连接。'],
  expired: ['logging', '检测期间日志文件已变化', '请重新检测以获取最新的日志文件。'],
  'list-denied': ['access', '当前账号无权列出二进制日志', '请联系管理员确认 REPLICATION CLIENT 权限，或切换连接。'],
  'read-denied': ['access', '当前账号无权读取日志事件', '请联系管理员确认 REPLICATION SLAVE 权限，或切换连接。'],
  'list-failed': ['logging', '无法获取二进制日志列表', '请检查实例状态及日志配置后重试。'],
  'read-failed': ['access', '无法验证日志事件读取能力', '请检查日志文件及实例是否支持读取 Binlog 事件。'],
};

function failure(code: BinlogProbeError): Failure {
  const [stage, reason, hint] = guidance[code];
  return {ok:false, stage, reason, hint};
}

export async function checkBinlog(registry: ConnectionRegistry, id: string, check: Check): Promise<BinlogCheck> {
  try {
    const result = await withReader(registry, id, check, (reader, access) => reader.probe(access));
    // Do not forward arbitrary driver fields, error strings, or a sampled event to the renderer.
    if (result?.ok === false && Object.hasOwn(guidance, result.code)) return failure(result.code);
    if (result?.ok !== true || !Array.isArray(result.files) || !result.files.length ||
        result.files.some(f => typeof f?.name !== 'string' || !f.name || !Number.isSafeInteger(f.size) || f.size < 0)) {
      return failure('list-failed');
    }
    return {ok:true, files:result.files.map(({name, size}) => ({name, size}))};
  } catch (error) {
    if (!(error instanceof BindingError)) throw error;
    if (error.stage === 'connection') return failure('connection');
    return {ok:false, stage:'capability', reason:error.message, hint:'请在扩展中心更新或启用支持 Binlog 读取的 MySQL 连接器，然后重新连接。'};
  }
}

export function listBinlogs(registry: ConnectionRegistry, id: string, check?: Check) {
  return withReader(registry, id, check, (reader, access) => reader.list(access));
}

export function readBinlog(registry: ConnectionRegistry, request: BinlogRequest, check?: Check) {
  return withReader(registry, request?.connectionId, check, (reader, access) => {
    const {file, position, limit} = request;
    return reader.read({file, position, limit}, access);
  });
}

export function scanBinlog(
  registry: ConnectionRegistry, request: BinlogScanRequest,
  check: Check, callbacks: Pick<BinlogScanAccess, 'matches' | 'progress' | 'signal'>,
) {
  return withReader(registry, request?.connectionId, check, (reader, access) => {
    const {file, position, limit, requestId, endPosition, maxEvents} = request;
    return reader.scan({file, position, limit, requestId, endPosition, maxEvents}, {...access, ...callbacks});
  });
}
