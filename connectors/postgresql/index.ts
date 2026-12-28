import type { ConnectionConfig } from '../../sdk/driver';
import { PostgresAdapter } from '@connbase/driver-postgresql';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new PostgresAdapter(config, host, port);
}
