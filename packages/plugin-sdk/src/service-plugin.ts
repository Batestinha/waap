import type { PluginAuthorization } from './access-types';
import type { ScopeClock, ScopeClockContext } from './clock';
import type { PluginManifest } from './manifest';
import type { PluginEphemeralStore } from './ephemeral-store';
import type { PluginServiceCaller, PluginServiceRegistration } from './services';

export interface ServicePluginContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  ai?: import('./ai').PluginAi | undefined;
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  pluginId: string;
  manifest: PluginManifest;
  services?: PluginServiceCaller | undefined;
  ephemeralStore: PluginEphemeralStore;
  configFor(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
}
export interface ServicePlugin extends PluginAuthorization {
  manifest: PluginManifest;
  registerServices(context: ServicePluginContext): PluginServiceRegistration[] | void;
}
