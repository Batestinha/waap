import type { AppConfig } from '../config';
import type { CommandRouter } from '../router/commandRouter';
import type { FlowEngine } from '../flows/flowEngine';
import type { BotJobQueue } from '../jobs/queue';
import type { PermissionManager } from '../core/permissionManager/permissionManager';
import type { PluginManifest } from './pluginManifest';

export interface PluginCommandContext {
  router: CommandRouter;
  permissions: PermissionManager;
  config: AppConfig;
  flowEngine: FlowEngine;
  queue: BotJobQueue;
}

export interface BotPlugin {
  manifest: PluginManifest;
  registerCommands(context: PluginCommandContext): void;
}
