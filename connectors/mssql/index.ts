import type { ConnectionConfig } from '../../sdk/driver';
import { MssqlAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new MssqlAdapter(config, host, port);
}
