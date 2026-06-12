import type { Logger } from 'pino';
import type { AuditLogger } from '../../../audit/auditLog';
import type { I18nService } from '../../../core/i18n';
import type { BotJobQueue } from '../../../jobs/queue';
import type { GroupCapabilities } from '../../../wa/transportTypes';
import type { PluginManifest } from '../manifest';
import type { PluginDataStore } from '../manager/pluginDataStore';
import type { PluginEphemeralStore } from './pluginEphemeralStore';

export type PluginGroupCapabilities = GroupCapabilities;

export interface PluginPermissionExplanation {
  allowed: boolean;
  reasons: string[];
}

export interface PluginRuntimeCatalog {
  listManifests(): PluginManifest[];
  enabledFor(pluginId: string, scopeId: string): Promise<boolean>;
  configFor(pluginId: string, scopeId: string): Promise<Record<string, unknown>>;
}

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
  catalog?: PluginRuntimeCatalog | undefined;
  botCapabilitiesFor?(groupWid: string): Promise<PluginGroupCapabilities | undefined>;
  explainPermission?(input: {
    actorWid: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
  }): Promise<PluginPermissionExplanation>;
}
