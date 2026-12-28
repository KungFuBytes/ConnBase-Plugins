declare module 'mssql' {
  namespace sql {
    export interface config {
      server: string;
      port?: number;
      user?: string;
      password?: string;
      database?: string;
      connectionTimeout?: number;
      requestTimeout?: number;
      options?: {
        encrypt?: boolean;
        trustServerCertificate?: boolean;
      };
    }

    export interface IRecordSet<T = Record<string, unknown>> extends Array<T> {
      columns: Record<string, { name: string }>;
    }

    export interface IResult<T = Record<string, unknown>> {
      columns?: { name: string }[][];
      recordset?: IRecordSet<T>;
      recordsets: IRecordSet<T>[];
      rowsAffected: number[];
    }

    export class Request {
      arrayRowMode: boolean;
      input(name: string, value: unknown): this;
      constructor(parent?: ConnectionPool | Transaction);
      query<T = Record<string, unknown>>(command: string): Promise<IResult<T>>;
    }

    export class Transaction {
      constructor(pool: ConnectionPool);
      begin(): Promise<void>;
      commit(): Promise<void>;
      rollback(): Promise<void>;
    }

    export class ConnectionPool {
      constructor(cfg: config);
      connect(): Promise<ConnectionPool>;
      close(): Promise<void>;
      request(): Request;
    }
  }

  export = sql;
}
