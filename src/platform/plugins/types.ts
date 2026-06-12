import type { AppConfig } from '../../config';
import type { CommandRouter } from '../../router/commandRouter';
import type { FlowEngine } from '../../flows/flowEngine';
import type { BotJobQueue } from '../../jobs/queue';
import type { PermissionManager } from '../../core/permissionManager/permissionManager';
import type { I18nService } from '../../core/i18n';
import type { PluginManifest } from './manifest';
import type { PluginDataStore } from './manager/pluginDataStore';
import type { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';

export interface PluginCommandContext {
  router: CommandRouter;
  permissions: PermissionManager;
  config: AppConfig;
  flowEngine: FlowEngine;
  queue: BotJobQueue;
  i18n: I18nService;
}

export interface BotPlugin {
  manifest: PluginManifest;
  registerCommands(context: PluginCommandContext): void;
  hooks?: PluginLifecycleHooks | undefined;
}

export interface PluginLifecycleContext {
  pluginId: string;
  fromVersion?: string | undefined;
  toVersion: string;
  fromDataVersion?: string | undefined;
  toDataVersion?: string | undefined;
  logger: Logger;
  pluginDataStore: PluginDataStore;
  prisma?: PrismaClient | undefined;
  config?: Record<string, unknown> | undefined;
}

export interface PluginLifecycleHooks {
  onInstall?(ctx: PluginLifecycleContext): Promise<void>;
  onUpdate?(ctx: PluginLifecycleContext): Promise<void>;
  onRemove?(ctx: PluginLifecycleContext): Promise<void>;
  migrateData?(ctx: PluginLifecycleContext): Promise<void>;
}
