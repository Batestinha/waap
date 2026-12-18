import type { PluginAuthorization } from './access-types';
import type { PluginCommandContext, PluginDiagnosticLogger } from './command-plugin';
import type { PluginStateContext } from './stateful-plugin';
import { requirePluginStateContext } from './stateful-plugin';
import type { ServicePluginContext } from './service-plugin';
import type { PluginCoveredGroup } from './hook-plugin';
import type { PluginRuntimeHooks } from './hooks';
import type { PluginManifest } from './manifest';
import type { PluginServiceRegistration } from './services';
import type { PluginDataStore } from './data-store';
import type { PluginMediaStore } from './media-store';
import type { PluginJobContext } from './jobs';
import type { PluginCancellationRegistration } from './cancellations';
import type { StableIdentityAddressResolution } from './identity';
import type { OutboundSendResult, SendTextOptions, SendMediaOptions, TransportFile } from './transport';
import type { TranslateFn, ResolvedLocale } from './i18n';

export interface PluginIdentityI18n {
  translator(locale: string): TranslateFn;
  translatorForIdentity(identityId: string, scopeId?: string): Promise<TranslateFn>;
  resolveIdentityLocale(identityId: string, scopeId?: string): Promise<ResolvedLocale>;
}

export interface PluginEnabledScope { scopeId: string; kind: string; name: string }

export interface PluginAccountStickers {
  /** Favourites (or unfavourites) 1–30 WebP stickers on the bot account. Audited. */
  setFavorite(input: { scopeId: string; files: TransportFile[]; favorite: boolean }): Promise<{ count: number }>;
  /**
   * Core API 0.3.71: the favourite stickers the bot account has now, as the lowercase hex SHA-256 of each sticker
   * file (the same bytes `setFavorite` was given). WhatsApp keeps favourites with the account, so they can vanish
   * when the account is registered again on a new primary device; compare this list with what you favourited.
   * Throws while WhatsApp can't sync the favourites. Hosts before 0.3.71 leave it undefined.
   */
  listFavorites?(input: { scopeId: string }): Promise<{ ids: string[] }>;
}

export interface IntegrationCommandContext<Configuration> extends PluginCommandContext, PluginStateContext, PluginJobContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  config: Configuration;
  i18n: PluginIdentityI18n;
  mediaStore?: PluginMediaStore | undefined;
  coveredGroupsForScope?: ((scopeId: string) => Promise<PluginCoveredGroup[]>) | undefined;
  /** Core API 0.3.24: active moderation standings in a scope where the plugin is enabled. */
  memberStandingsForScope?: import('./member-standing').PluginMemberStandingsForScope | undefined;
  /** Core API 0.3.25: a member guide for a scope where the plugin is enabled, built from the /help data. */
  newcomerGuideFor?: import('./newcomer-guide').PluginNewcomerGuideFor | undefined;
}

export interface IntegrationServiceContext<Configuration> extends ServicePluginContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  config: Configuration;
}

export interface IntegrationRuntimeContext<Configuration> extends IntegrationServiceContext<Configuration> {
  unitId?: string | undefined;
  profileId?: string | undefined;
  getIdentityProfilePicture?: ((identityId: string) => Promise<import('./transport').ProfilePictureResult>) | undefined;
  logger: PluginDiagnosticLogger;
  dataStore: PluginDataStore;
  i18n: PluginIdentityI18n;
  mediaStore?: PluginMediaStore | undefined;
  /** Core API 0.3.20: favourite stickers on the bot's own account (synced to its devices). */
  accountStickers?: PluginAccountStickers | undefined;
  /** Core API 0.3.16: read-only access to archived stickers in the plugin's scopes. */
  archivedStickers?: import('./chat-archive').PluginArchivedStickers | undefined;
  /** Catalog keys with saved attachments in this enabled scope, including inherited account attachments. */
  messageSlotsWithAttachments?(scopeId: string): Promise<ReadonlySet<string>>;
  enqueuePluginJob?: PluginJobContext['enqueuePluginJob'] | undefined;
  coveredGroupsForScope?: ((scopeId: string) => Promise<PluginCoveredGroup[]>) | undefined;
  /** Core API 0.3.24: active moderation standings in a scope where the plugin is enabled. */
  memberStandingsForScope?: import('./member-standing').PluginMemberStandingsForScope | undefined;
  /** Core API 0.3.25: a member guide for a scope where the plugin is enabled, built from the /help data. */
  newcomerGuideFor?: import('./newcomer-guide').PluginNewcomerGuideFor | undefined;
  listEnabledScopes?(): Promise<PluginEnabledScope[]>;
  currentMemberIdentityIdsForScope?: ((scopeId: string) => Promise<string[]>) | undefined;
  resolveStableIdentityById?(identityId: string): Promise<StableIdentityAddressResolution>;
  pinMessage?(messageId: string, durationSeconds: number): Promise<void>;
  unpinMessage?(messageId: string): Promise<void>;
  editMessage?(messageId: string, text: string, options?: SendTextOptions): Promise<void>;
  sendText?(chatId: string, text: string, options?: SendTextOptions): Promise<OutboundSendResult>;
  sendMedia?(chatId: string, file: TransportFile, options?: SendMediaOptions): Promise<OutboundSendResult>;
}

export function requireIntegrationCommandContext<Configuration>(context: IntegrationCommandContext<Configuration>) {
  const state = requirePluginStateContext(context);
  if (!context.enqueuePluginJob) throw new Error('Plugin commands require host-bound job scheduling.');
  return { ...state, config: context.config, enqueuePluginJob: context.enqueuePluginJob };
}

export interface IntegrationPlugin<Configuration> extends PluginAuthorization {
  manifest: PluginManifest;
  /**
   * Core API 0.3.78 (Bot Profiles): this plugin's databases can be shared by the bots of a crew. Set it once the plugin
   * is safe with several writers (no exclusive in-memory caches, idempotent jobs, short transactions); the host then
   * keeps its databases in the crew's folder once the crew's data moved there. Default false (one set per bot).
   */
  crewSharedData?: boolean | undefined;
  registerCommands?(context: IntegrationCommandContext<Configuration>): void | Promise<void>;
  registerCancellations?(context: IntegrationCommandContext<Configuration>): PluginCancellationRegistration[] | void;
  registerHooks?(context: IntegrationRuntimeContext<Configuration>): PluginRuntimeHooks | void;
  registerServices?(context: IntegrationServiceContext<Configuration>): PluginServiceRegistration[] | void;
}
