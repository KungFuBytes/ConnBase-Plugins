declare module 'sql.js/dist/sql-wasm.wasm?url&inline' {
  const wasmUrl: string;
  export default wasmUrl;
}

declare module 'sql.js' {
  export interface Statement {
    getColumnNames(): string[];
    get(): unknown[];
    step(): boolean;
    getAsObject(): Record<string, unknown>;
    free(): boolean;
  }

  export interface Database {
    run(sql: string, params?: unknown[]): Database;
    prepare(sql: string, params?: unknown[]): Statement;
    exec(sql: string): { columns: string[]; values: unknown[][] }[];
    getRowsModified(): number;
    export(): Uint8Array;
    close(): void;
  }

  export interface SqlJsStatic {
    Database: new (data?: ArrayLike<number> | Buffer | null) => Database;
  }

  export default function initSqlJs(config?: {
    wasmBinary: Uint8Array;
  }): Promise<SqlJsStatic>;
}
