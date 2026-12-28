import type { ConnectionConfig } from '../../sdk/driver';
import { ClickhouseAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new ClickhouseAdapter(config, host, port);
}
