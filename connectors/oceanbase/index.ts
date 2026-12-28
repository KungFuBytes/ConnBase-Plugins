import type { ConnectionConfig } from '../../sdk/driver';
import { MysqlAdapter } from '@connbase/driver-mysql';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new MysqlAdapter(config, host, port);
}
