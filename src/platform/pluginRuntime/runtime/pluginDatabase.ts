import { mkdirSync } from 'node:fs';
import { readdir, readFile } from 'node:fs/promises';
import path from 'node:path';
import type { Logger } from 'pino';
import type { PluginDatabaseManifest } from '../manifest';

import type { PluginDatabaseValue, PluginDatabaseRow, PluginDatabaseRunResult, PluginDatabaseStatement, PluginDatabase, PluginDatabaseRegistry } from '../../../../packages/plugin-sdk/src/database';
export type { PluginDatabaseValue, PluginDatabaseRow, PluginDatabaseRunResult, PluginDatabaseStatement, PluginDatabase, PluginDatabaseRegistry } from '../../../../packages/plugin-sdk/src/database';

/**
 * Where a plugin's databases live: `<rootDir>/<owner>/<plugin>/`. Normally the plugin directory root and the bot's
 * account; for a crew-shared plugin (Bot Profiles v2, after its crew's data moved) `<root>/crews` and the crew id.
 */
export interface PluginDataHome {
  rootDir: string;
  owner: string;
}

export interface PluginDatabaseRegistryOptions {
  rootDir: string;
  whatsAppAccountId: string;
  pluginId: string;
  declarations: readonly PluginDatabaseManifest[];
  logger?: Logger | undefined;
  readOnly?: boolean | undefined;
}

export interface PluginDatabaseMigrationOptions extends PluginDatabaseRegistryOptions {
  packageDir: string;
  /** Exact `database:filename` approvals issued by an offline cutover owner. */
  operatorMigrationApprovals?: readonly string[] | undefined;
}

type RawDatabaseSync = {
  exec(sql: string): void;
  prepare(sql: string): RawStatementSync;
  close(): void;
};

type RawStatementSync = {
  all(...params: PluginDatabaseValue[]): PluginDatabaseRow[];
  get(...params: PluginDatabaseValue[]): PluginDatabaseRow | undefined;
  run(...params: PluginDatabaseValue[]): PluginDatabaseRunResult;
};

type DatabaseSyncConstructor = new (location: string, options?: { readOnly?: boolean }) => RawDatabaseSync;

const MIGRATION_TABLE = '_plugin_database_migrations';
let cachedSqliteConstructor: DatabaseSyncConstructor | undefined;

export function createPluginDatabaseRegistry(options: PluginDatabaseRegistryOptions): PluginDatabaseRegistry {
  return new SqlitePluginDatabaseRegistry(options);
}

export async function migratePluginDatabases(options: PluginDatabaseMigrationOptions): Promise<void> {
  const registry = new SqlitePluginDatabaseRegistry(options);
  const operatorMigrationApprovals = new Set(options.operatorMigrationApprovals ?? []);
  try {
    for (const declaration of options.declarations) {
      await migrateDatabase(
        registry.open(declaration.name),
        declaration,
        options.packageDir,
        operatorMigrationApprovals,
        options.logger
      );
    }
    if (operatorMigrationApprovals.size > 0) {
      throw new Error('Plugin database migration received an unknown operator migration approval.');
    }
  } finally {
    registry.closeAll();
  }
}

export function pluginDatabaseDirectory(rootDir: string, whatsAppAccountId: string, pluginId: string): string {
  return path.join(
    path.resolve(rootDir),
    sanitizePathSegment(whatsAppAccountId),
    sanitizePathSegment(pluginId)
  );
}

export function pluginDatabaseFilePath(
  rootDir: string,
  whatsAppAccountId: string,
  pluginId: string,
  declaration: PluginDatabaseManifest
): string {
  return path.join(pluginDatabaseDirectory(rootDir, whatsAppAccountId, pluginId), `${sanitizePathSegment(declaration.name)}.sqlite`);
}

export function pluginDatabaseFilePaths(
  rootDir: string,
  whatsAppAccountId: string,
  pluginId: string,
  declaration: PluginDatabaseManifest
): string[] {
  const filePath = pluginDatabaseFilePath(rootDir, whatsAppAccountId, pluginId, declaration);
  return [filePath, `${filePath}-wal`, `${filePath}-shm`];
}

class SqlitePluginDatabaseRegistry implements PluginDatabaseRegistry {
  private readonly declarations: Map<string, PluginDatabaseManifest>;
  private readonly opened = new Map<string, PluginDatabase>();

  constructor(private readonly options: PluginDatabaseRegistryOptions) {
    this.declarations = new Map(options.declarations.map((declaration) => [declaration.name, declaration]));
  }

  open(name: string): PluginDatabase {
    const declaration = this.declarations.get(name);
    if (!declaration) {
      throw new Error(`Plugin ${this.options.pluginId} does not declare database ${name}.`);
    }
    const existing = this.opened.get(name);
    if (existing) {
      return existing;
    }
    const filePath = (this.options.readOnly ? pluginDatabaseFilePath : ensureDatabaseFilePath)(
      this.options.rootDir, this.options.whatsAppAccountId, this.options.pluginId, declaration);
    const database = new NodeSqlitePluginDatabase(name, filePath, this.options.readOnly);
    this.opened.set(name, database);
    return database;
  }

  closeAll(): void {
    for (const database of this.opened.values()) {
      database.close();
    }
    this.opened.clear();
  }
}

class NodeSqlitePluginDatabase implements PluginDatabase {
  private readonly raw: RawDatabaseSync;

  constructor(
    readonly name: string,
    readonly filePath: string,
    private readonly readOnly = false
  ) {
    this.raw = new (loadDatabaseSync())(filePath, { readOnly });
    this.exec('PRAGMA foreign_keys = ON;');
    this.exec('PRAGMA busy_timeout = 5000;');
    if (!readOnly) this.exec('PRAGMA journal_mode = WAL;');
  }

  exec(sql: string): void {
    this.raw.exec(sql);
  }

  prepare(sql: string): PluginDatabaseStatement {
    const statement = this.raw.prepare(sql);
    return {
      all<T extends PluginDatabaseRow = PluginDatabaseRow>(...params: PluginDatabaseValue[]): T[] {
        return statement.all(...params) as T[];
      },
      get<T extends PluginDatabaseRow = PluginDatabaseRow>(...params: PluginDatabaseValue[]): T | undefined {
        return statement.get(...params) as T | undefined;
      },
      run(...params: PluginDatabaseValue[]): PluginDatabaseRunResult {
        return statement.run(...params);
      }
    };
  }

  all<T extends PluginDatabaseRow = PluginDatabaseRow>(sql: string, ...params: PluginDatabaseValue[]): T[] {
    return this.prepare(sql).all<T>(...params);
  }

  get<T extends PluginDatabaseRow = PluginDatabaseRow>(sql: string, ...params: PluginDatabaseValue[]): T | undefined {
    return this.prepare(sql).get<T>(...params);
  }

  run(sql: string, ...params: PluginDatabaseValue[]): PluginDatabaseRunResult {
    return this.prepare(sql).run(...params);
  }

  transaction<T>(operation: () => T): T {
    this.exec(this.readOnly ? 'BEGIN;' : 'BEGIN IMMEDIATE;');
    try {
      const result = operation();
      this.exec('COMMIT;');
      return result;
    } catch (error) {
      this.exec('ROLLBACK;');
      throw error;
    }
  }

  close(): void {
    this.raw.close();
  }
}

function loadDatabaseSync(): DatabaseSyncConstructor {
  if (cachedSqliteConstructor) {
    return cachedSqliteConstructor;
  }
  try {
    const moduleValue = require('node:sqlite') as { DatabaseSync?: DatabaseSyncConstructor | undefined };
    if (!moduleValue.DatabaseSync) {
      throw new Error('DatabaseSync export is missing.');
    }
    cachedSqliteConstructor = moduleValue.DatabaseSync;
    return cachedSqliteConstructor;
  } catch (error) {
    const reason = error instanceof Error ? error.message : String(error);
    throw new Error(`Plugin SQLite databases require Node's node:sqlite DatabaseSync API. ${reason}`);
  }
}

async function migrateDatabase(
  database: PluginDatabase,
  declaration: PluginDatabaseManifest,
  packageDir: string,
  operatorMigrationApprovals: Set<string>,
  logger?: Logger | undefined
): Promise<void> {
  database.exec(`
    CREATE TABLE IF NOT EXISTS ${MIGRATION_TABLE} (
      name TEXT PRIMARY KEY,
      appliedAt TEXT NOT NULL
    );
  `);
  const { migrationDir, entries } = await migrationDirectory(packageDir, declaration);
  const operatorMigrations = new Set(declaration.operatorMigrations ?? []);
  for (const filename of operatorMigrations) {
    if (!entries.includes(filename)) {
      throw new Error(
        `Plugin database ${declaration.name} declares missing operator migration ${filename}.`
      );
    }
  }
  for (const filename of entries) {
    const operatorMigration = operatorMigrations.has(filename);
    const approvalKey = `${declaration.name}:${filename}`;
    const operatorApproved = operatorMigration && operatorMigrationApprovals.delete(approvalKey);
    const existing = database.get(`SELECT name FROM ${MIGRATION_TABLE} WHERE name = ?`, filename);
    if (existing) {
      continue;
    }
    if (operatorMigration && !operatorApproved) {
      throw new Error(
        `Plugin database ${declaration.name} requires coordinated operator migration ${filename}; runtime startup will not apply it.`
      );
    }
    const sql = await readFile(path.join(migrationDir, filename), 'utf8');
    database.transaction(() => {
      database.exec(sql);
      database.run(
        `INSERT INTO ${MIGRATION_TABLE} (name, appliedAt) VALUES (?, ?)`,
        filename,
        new Date().toISOString()
      );
    });
    logger?.info({ database: declaration.name, migration: filename }, 'Plugin database migration applied');
  }
}

function ensureDatabaseFilePath(
  rootDir: string,
  whatsAppAccountId: string,
  pluginId: string,
  declaration: PluginDatabaseManifest
): string {
  const databaseDir = pluginDatabaseDirectory(rootDir, whatsAppAccountId, pluginId);
  mkdirSync(databaseDir, { recursive: true });
  return pluginDatabaseFilePath(rootDir, whatsAppAccountId, pluginId, declaration);
}

async function migrationDirectory(packageDir: string, declaration: PluginDatabaseManifest) {
  const migrationDir = safePackagePath(packageDir, declaration.migrations);
  const entries = (await readdir(migrationDir, { withFileTypes: true }))
    .filter((entry) => entry.isFile() && entry.name.endsWith('.sql'))
    .map((entry) => entry.name)
    .sort();
  return { migrationDir, entries };
}

export async function migrationFiles(packageDir: string, declaration: PluginDatabaseManifest) {
  const { migrationDir, entries } = await migrationDirectory(packageDir, declaration);
  return Promise.all(entries.map(async name => ({ name, sql: await readFile(path.join(migrationDir, name), 'utf8') })));
}

function safePackagePath(packageDir: string, relativePath: string): string {
  const root = path.resolve(packageDir);
  const candidate = path.resolve(root, relativePath);
  if (!isPathInside(candidate, root)) {
    throw new Error(`Plugin database migrations path escapes package directory: ${relativePath}`);
  }
  return candidate;
}

function sanitizePathSegment(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_.-]+/g, '_') || 'default';
}

function isPathInside(candidate: string, root: string): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}
