import type { PluginAuthorization } from './access-types';
import type { PluginTranslationService } from './i18n';
import type { PluginCommandRouter } from './commands';
import type { ScopeClock, ScopeClockContext } from './clock';
import type { TranslateFn } from './i18n';
import type { PluginManifest } from './manifest';
import type { PluginServiceCaller, PluginServiceRegistration } from './services';
import type { ServicePluginContext } from './service-plugin';
import type { AssistantTool } from './assistant-tools';

export interface PluginDiagnosticLogger {
  warn(fields: Record<string, unknown>, message: string): void;
}

export interface PluginCommandContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  ai?: import('./ai').PluginAi | undefined;
  router: PluginCommandRouter;
  i18n: Partial<PluginTranslationService> & { translator(locale: string): TranslateFn };
  logger?: PluginDiagnosticLogger | undefined;
  services?: PluginServiceCaller | undefined;
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
}

export interface CommandPlugin<C extends PluginCommandContext = PluginCommandContext, S extends ServicePluginContext = ServicePluginContext> extends PluginAuthorization {
  manifest: PluginManifest;
  registerCommands?(context: C): void | Promise<void>;
  registerAssistantTools?(context: C): AssistantTool[] | void;
  registerServices?(context: S): PluginServiceRegistration[] | void;
}
