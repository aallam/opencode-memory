declare module "bun:sqlite" {
  export interface DatabaseOptions {
    create?: boolean;
    readonly?: boolean;
  }

  export interface RunResult {
    changes?: number | bigint;
    lastInsertRowid?: number | bigint;
  }

  export interface Statement {
    run(...params: unknown[]): RunResult;
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
  }

  export class Database {
    constructor(path: string, options?: DatabaseOptions);
    exec(sql: string): void;
    query(sql: string): Statement;
    close(): void;
  }
}
