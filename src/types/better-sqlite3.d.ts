declare module "better-sqlite3" {
  interface Statement {
    get(...params: unknown[]): unknown;
    all(...params: unknown[]): unknown[];
    iterate(...params: unknown[]): IterableIterator<unknown>;
    run(...params: unknown[]): { changes: number };
  }

  interface Database {
    prepare(sql: string): Statement;
    exec(sql: string): void;
    pragma(source: string): unknown;
    close(): void;
  }

  interface DatabaseConstructor {
    new (
      filename: string,
      options?: { readonly?: boolean; fileMustExist?: boolean },
    ): Database;
  }

  const Database: DatabaseConstructor;
  export default Database;
}
