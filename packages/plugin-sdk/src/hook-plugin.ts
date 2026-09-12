import type { ServicePluginContext } from './service-plugin';
import type { PluginManifest } from './manifest';
import type { PluginRuntimeHooks } from './hooks';
import type { StableIdentityAddressResolution } from './identity';
import type { WhatsAppUserProfileNames } from './transport';

export interface PluginCoveredGroup {
  scopeId: string;
  groupId: string;
  groupWid: string;
  groupDisplayName?: string | undefined;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
}

/** Capabilities supplied by the host; no host configuration or account database is imported. */
export interface PluginHookContext extends ServicePluginContext {
  coveredGroupsForScope?(scopeId: string): Promise<PluginCoveredGroup[]>;
  getUserProfileNames?(wids: string[]): Promise<WhatsAppUserProfileNames[]>;
  isKnownContact?(wid: string): Promise<boolean>;
  resolveIdentityAddress?(wid: string): Promise<StableIdentityAddressResolution>;
}

export interface HookPlugin<C extends PluginHookContext = PluginHookContext> {
  manifest: PluginManifest;
  registerHooks(context: C): PluginRuntimeHooks | void;
}
