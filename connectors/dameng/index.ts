import type { ConnectionConfig } from '../../sdk/driver';
import { DamengAdapter } from './adapter';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new DamengAdapter(config, host, port);
}
