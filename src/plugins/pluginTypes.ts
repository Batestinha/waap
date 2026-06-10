import type { AppConfig } from '../config';
import type { CommandRouter } from '../router/commandRouter';
import type { FlowEngine } from '../flows/flowEngine';
import type { BotJobQueue } from '../jobs/queue';
import type { PermissionManager } from '../core/permissionManager/permissionManager';
import type { I18nService } from '../core/i18n';
import type { PluginManifest } from './pluginManifest';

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
}
