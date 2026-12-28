import type { ConnectionConfig } from '../../sdk/driver';
import { SqliteAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new SqliteAdapter(config);
}
