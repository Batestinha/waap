import type { ScopeClock, ScopeClockContext } from './clock';
import type { PluginManifest } from './manifest';
import type { PluginEphemeralStore } from './ephemeral-store';
import type { PluginServiceRegistration } from './services';

export interface ServicePluginContext {
  clockFor?(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  pluginId: string;
  manifest: PluginManifest;
  ephemeralStore: PluginEphemeralStore;
  configFor(scopeId: string, actorIdentityId?: string | undefined): Promise<Record<string, unknown>>;
  enabledFor(scopeId: string): Promise<boolean>;
}
export interface ServicePlugin {
  manifest: PluginManifest;
  registerServices(context: ServicePluginContext): PluginServiceRegistration[] | void;
}
