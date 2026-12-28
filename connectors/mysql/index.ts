import type { ConnectionConfig } from '../../sdk/driver';
import { BINLOG_READER } from '../../sdk/binlog';
import { MysqlAdapter, type RowDataPacket } from '@connbase/driver-mysql';
import { createBinlogReader } from './binlog';

/** Only this connector advertises binary logs, even when another driver speaks the same protocol. */
class MysqlConnector extends MysqlAdapter {
  constructor(...args: ConstructorParameters<typeof MysqlAdapter>) {
    super(...args);
    Object.assign(this.capabilities, { [BINLOG_READER]: createBinlogReader(this) });
  }

  async showBinaryLogs(): Promise<RowDataPacket[]> {
    const [rows] = await this.ensurePool().query<RowDataPacket[]>({
      sql: 'SHOW BINARY LOGS',
      timeout: 15000,
    });
    return rows;
  }

  async showBinlogEvents(file: string, position: number, limit: number): Promise<RowDataPacket[]> {
    const [rows] = await this.ensurePool().query<RowDataPacket[]>({
      sql: 'SHOW BINLOG EVENTS IN ? FROM ? LIMIT ?',
      values: [file, position, limit],
      timeout: 15000,
    });
    return rows;
  }
}

export function createAdapter(config: ConnectionConfig, host: string, port: number, tunneled: boolean) {
  return new MysqlConnector(config, host, port);
}
