import type { Logger } from 'pino';
import type { AuditLogger } from '../../../audit/auditLog';
import type { I18nService } from '../../../core/i18n';
import type { BotJobQueue } from '../../../jobs/queue';
import type { PluginManifest } from '../manifest';
import type { PluginDataStore } from '../manager/pluginDataStore';
import type { PluginEphemeralStore } from './pluginEphemeralStore';

export interface PluginRuntimeContext {
  pluginId: string;
  manifest: PluginManifest;
  logger: Logger;
  audit: AuditLogger;
  dataStore: PluginDataStore;
  ephemeralStore: PluginEphemeralStore;
  queue: BotJobQueue;
  i18n: I18nService;

  configFor(scopeId: string): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
}
