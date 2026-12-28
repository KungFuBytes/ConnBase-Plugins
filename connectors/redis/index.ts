import type { ConnectionConfig } from '../../sdk/driver';
import { IoredisAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new IoredisAdapter(config, host, port);
}
