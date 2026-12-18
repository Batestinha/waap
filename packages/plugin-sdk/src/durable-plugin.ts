import type { PluginAuthorization } from './access-types';
import type { PluginCommandContext } from './command-plugin';
import type { PluginStateContext } from './stateful-plugin';
import { requirePluginStateContext } from './stateful-plugin';
import type { IntegrationRuntimeContext } from './integration-plugin';
import type { PluginJobContext } from './jobs';
import type { PluginDurable, PluginDurableFunctions } from './durable';
import type { DurableFlowEngine } from './durable-flow';
import type { PluginDatabaseRegistry } from './database';
import type { PluginMediaStore } from './media-store';
import type { PluginEphemeralStore } from './ephemeral-store';
import type { StableIdentityAddressResolution } from './identity';
import type { PollVoteReadback, PollVoteReadbackOptions, GroupParticipantSnapshot, GroupCapabilities, TransportAdapter, NormalizedMessage } from './transport';
import type { MessageActor } from './message-actor';
import type { TranslateFn, ResolvedLocale, LanguagePackScope, PluginTranslationService } from './i18n';
import type { PluginManifest } from './manifest';
import type { PluginRuntimeHooks } from './hooks';
import type { PluginCancellationRegistration } from './cancellations';
import type { PluginServiceRegistration } from './services';
import type { AssistantTool } from './assistant-tools';
import type { CurrentManagedGroupMembershipMode } from './access-types';

export interface PluginScopedI18n extends PluginTranslationService {
  getDefaultLocale(): string;
  translator(locale: string, scopes?: LanguagePackScope[]): TranslateFn;
  translatorForIdentity(identityId: string, scopeId?: string): Promise<TranslateFn>;
  translatorForScope(scopeId: string): Promise<TranslateFn>;
  resolveIdentityLocale(identityId: string, scopeId?: string): Promise<ResolvedLocale>;
  resolveScopeLocale(scopeId: string): Promise<ResolvedLocale>;
  resolveLocale(context: { message: NormalizedMessage; actor?: MessageActor | undefined; scopeId?: string | undefined }): Promise<ResolvedLocale>;
}

export interface PluginAuditLogger {
  record(input: { actorIdentityId?: string | undefined; scopeId?: string | undefined; groupId?: string | undefined;
    action: string; targetJson?: unknown; metadataJson?: unknown }): Promise<void>;
}
export interface PluginPermissionExplanation { allowed: boolean; reasons: string[] }
export interface PluginPermissionRequest {
  actorIdentityId: string;
  action: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  pluginId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  requiresCurrentManagedGroupMembership?: boolean | undefined;
  currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
  allowCurrentManagedGroupMember?: boolean | undefined;
  /** Core API 0.3.77: allowed unless denied (an exception) or revoked (a plugin suspension), as permissionDefault 'allow'. */
  permissionAllowedByDefault?: boolean | undefined;
  targetIdentityId?: string | undefined;
}
export interface DurablePluginCapabilities {
  /** Core API 0.3.27 provides durable public and private poll delivery. */
  polls?: import('./host-polls').HostPolls | undefined;
  privatePolls?: import('./host-polls').HostPrivatePolls | undefined;
  databases?: PluginDatabaseRegistry | undefined;
  mediaStore?: PluginMediaStore | undefined;
  getAuthoritativeGroupParticipantSnapshot?(groupWid: string): Promise<GroupParticipantSnapshot>;
  getCurrentBotWid?(): Promise<string | undefined>;
  /** Core API 0.3.59: every bot of this operator, also stopped ones; throws rather than return part of the list. */
  getOperatorBots?: import('./operator-bots').PluginGetOperatorBots | undefined;
  resolveIdentityAddress?(wid: string): Promise<StableIdentityAddressResolution>;
  resolveStableIdentityById?(identityId: string): Promise<StableIdentityAddressResolution>;
  pollVoteReadbackFor?(pollWaMsgId: string, options?: PollVoteReadbackOptions): Promise<PollVoteReadback>;
  releasePollSendReceipt?(chatId: string, idempotencyKey: string): Promise<boolean>;
  explainPermission?(input: PluginPermissionRequest): Promise<PluginPermissionExplanation>;
  /** Core API 0.3.95: start, signal and look at this plugin's durable functions (durable.ts). */
  durable?: PluginDurable | undefined;
}

export interface DurablePluginCommandContext<Configuration = unknown> extends PluginCommandContext, PluginStateContext, PluginJobContext, DurablePluginCapabilities {
  unitId?: string | undefined;
  profileId?: string | undefined;
  config: Configuration;
  i18n: PluginScopedI18n;
  flowEngine: DurableFlowEngine;
  ephemeralStore?: PluginEphemeralStore | undefined;
  enabledFor?: ((scopeId: string) => Promise<boolean>) | undefined;
  setConfig?(scopeId: string, config: Record<string, unknown>): Promise<void>;
}

export interface DurablePluginRuntimeContext<Configuration = unknown> extends IntegrationRuntimeContext<Configuration>, DurablePluginCapabilities {
  unitId?: string | undefined;
  profileId?: string | undefined;
  i18n: PluginScopedI18n;
  audit: PluginAuditLogger;
  logger: { warn(fields: Record<string, unknown>, message: string): void; error(fields: Record<string, unknown>, message: string): void };
  flowEngine?: DurableFlowEngine | undefined;
}

export interface DurablePluginServiceContext<Configuration = unknown> extends DurablePluginRuntimeContext<Configuration> {
  unitId?: string | undefined;
  profileId?: string | undefined;
  platform: { transport: Pick<TransportAdapter, 'getGroupCapabilities' | 'sendPoll' | 'getPollSendReceipt' | 'releasePollSendReceipt'> };
}

export function requireDurableCommandRuntime<Configuration>(context: Omit<DurablePluginCommandContext<Configuration>, 'router'>) {
  const state = requirePluginStateContext(context);
  if (!context.ephemeralStore || !context.setConfig || !context.enqueuePluginJob) throw new Error('Plugin commands require durable state and host-bound scheduling.');
  return { ...state, config: context.config, databases: context.databases, mediaStore: context.mediaStore,
    ephemeralStore: context.ephemeralStore, services: context.services, setConfig: context.setConfig, enqueuePluginJob: context.enqueuePluginJob };
}
export type DurableCommandRuntime<Configuration = unknown> = ReturnType<typeof requireDurableCommandRuntime<Configuration>>;

export function pluginWorkflowGroupCapabilities(context: DurablePluginServiceContext, groupWid: string): Promise<GroupCapabilities> {
  return context.platform.transport.getGroupCapabilities(groupWid);
}

export interface DurablePlugin<Configuration = unknown> extends PluginAuthorization {
  lifecycle?: import('./plugin-lifecycle').PluginLifecycleHooks | undefined;
  manifest: PluginManifest;
  /**
   * Core API 0.3.78 (Bot Profiles): this plugin's databases can be shared by the bots of a crew. Set it once the plugin
   * is safe with several writers (no exclusive in-memory caches, idempotent jobs, short transactions); the host then
   * keeps its databases in the crew's folder once the crew's data moved there. Default false (one set per bot).
   */
  crewSharedData?: boolean | undefined;
  registerCommands?(context: DurablePluginCommandContext<Configuration>): void | Promise<void>;
  registerCancellations?(context: DurablePluginCommandContext<Configuration>): PluginCancellationRegistration[] | void;
  registerHooks?(context: DurablePluginRuntimeContext<Configuration>): PluginRuntimeHooks | void;
  registerAssistantTools?(context: DurablePluginCommandContext<Configuration>): AssistantTool[] | void;
  registerServices?(context: DurablePluginServiceContext<Configuration>): PluginServiceRegistration[] | void;
  /**
   * Core API 0.3.95: this plugin's durable functions by name (durable.ts). Called once when the plugin loads; a run
   * the host recovered waits for it.
   */
  registerDurable?(context: DurablePluginServiceContext<Configuration>): PluginDurableFunctions | void;
}
