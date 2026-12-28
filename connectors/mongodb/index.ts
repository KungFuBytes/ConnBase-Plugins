import type { ConnectionConfig } from '../../sdk/driver';
import { MongodbAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new MongodbAdapter(config, host, port, tunneled);
}
