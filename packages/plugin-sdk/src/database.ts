export type PluginDatabaseValue = string | number | bigint | Buffer | null;
export type PluginDatabaseRow = Record<string, unknown>;

export interface PluginDatabaseRunResult {
  changes: number;
  lastInsertRowid: number | bigint;
}

export interface PluginDatabaseStatement {
  all<T extends PluginDatabaseRow = PluginDatabaseRow>(...params: PluginDatabaseValue[]): T[];
  get<T extends PluginDatabaseRow = PluginDatabaseRow>(...params: PluginDatabaseValue[]): T | undefined;
  run(...params: PluginDatabaseValue[]): PluginDatabaseRunResult;
}

export interface PluginDatabase {
  readonly name: string;
  readonly filePath: string;
  exec(sql: string): void;
  prepare(sql: string): PluginDatabaseStatement;
  all<T extends PluginDatabaseRow = PluginDatabaseRow>(sql: string, ...params: PluginDatabaseValue[]): T[];
  get<T extends PluginDatabaseRow = PluginDatabaseRow>(sql: string, ...params: PluginDatabaseValue[]): T | undefined;
  run(sql: string, ...params: PluginDatabaseValue[]): PluginDatabaseRunResult;
  transaction<T>(operation: () => T): T;
  close(): void;
}

export interface PluginDatabaseRegistry {
  open(name: string): PluginDatabase;
  closeAll(): void;
}
