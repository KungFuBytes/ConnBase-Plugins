import type { ConnectionConfig } from '../../sdk/driver';
import { SshSftpAdapter } from './adapter';
export { createSshTunnel, createSshHub } from './tunnel';

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new SshSftpAdapter(config, host, port);
}
