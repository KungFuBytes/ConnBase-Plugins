import type { ConnectionConfig } from '../../sdk/driver';
import { ElasticsearchAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new ElasticsearchAdapter(config, host, port);
}
