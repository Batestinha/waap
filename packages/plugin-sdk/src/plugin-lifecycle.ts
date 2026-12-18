import type { PluginDataStore } from './data-store';
import type { PluginDatabaseRegistry } from './database';
export interface PluginConfigurationLayer {
  id: string;
  unitId?: string | undefined;
  profileId?: string | null | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string | null;
  identityId?: string | undefined;
  config: Record<string, unknown>;
}
export interface PluginConfigurationMigrationInput {
  scopes: Array<{ id: string; parentScopeId: string | null }>;
  layers: PluginConfigurationLayer[];
  /** Snapshot of enabled persisted language packs in the same transaction as the config backup. */
  languagePacks?: Array<{ scopeKind: string; profileId?: string; scopeId: string; locale: string; catalogs: Record<string, Record<string, string>> }>;
}
export interface PluginConfigurationLayerPatch {
  unitId?: string | undefined;
  profileId?: string | null | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string | null;
  identityId?: string | undefined;
  config: Record<string, unknown>;
}
export type PluginConfigurationMigrator = (key: string, transform: (input: PluginConfigurationMigrationInput) => PluginConfigurationLayerPatch[]) => Promise<{ changed: number; backupKey: string }>;
export interface PluginLogger {
  warn(fields: object | string, message?: string): void;
  error(fields: object | string, message?: string): void;
  info(fields: object | string, message?: string): void;
}
export interface PluginLifecycleContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  pluginId: string;
  whatsAppAccountId: string;
  /** Stable removal generation used to make retried removal hooks idempotent. */
  lifecycleOperationId?: string | undefined;
  fromVersion?: string | undefined;
  toVersion: string;
  fromDataVersion?: string | undefined;
  toDataVersion?: string | undefined;
  logger: PluginLogger;
  pluginDataStore: PluginDataStore;
  databases?: PluginDatabaseRegistry | undefined;
  /** Atomic, idempotent migration of this plugin's own configuration, with an original-layer backup. */
  migrateConfiguration?: PluginConfigurationMigrator | undefined;
  /** Exact persisted lookup owned by the platform identity service. */
  resolvePersistedIdentityId?(wid: string): Promise<string>;
  config?: Record<string, unknown> | undefined;
}

export interface PluginLifecycleHooks {
  onInstall?(ctx: PluginLifecycleContext): Promise<void>;
  onUpdate?(ctx: PluginLifecycleContext): Promise<void>;
  /** Must be idempotent for repeated calls with the same lifecycleOperationId. */
  onRemove?(ctx: PluginLifecycleContext): Promise<void>;
  migrateData?(ctx: PluginLifecycleContext): Promise<void>;
}
