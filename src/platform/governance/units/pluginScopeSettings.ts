import { configuredTextLocale, withConfiguredTextLocale } from '../../i18n/configuredTextContext';
import { currentScopeClockContext, withScopeClockContext } from '../scopes/scopeClockContext';
import type { ScopeClock, ScopeClockContext } from '../scopes/scopeClock';
import type { EnabledPluginScope } from '../../pluginRuntime/manager/pluginManager';
import type { UnitResolver } from './unitResolver';

/** The PluginManager calls plugin-facing code makes, keyed by Bot Profile. */
export interface ProfileKeyedPluginSettings {
  isEnabled(pluginId: string, botProfileId: string): Promise<boolean>;
  resolveConfig(pluginId: string, botProfileId: string, actorIdentityId?: string | undefined): Promise<{ config: Record<string, unknown> }>;
  configure(pluginId: string, botProfileId: string, config: unknown): Promise<void>;
  clockFor(botProfileId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  /** Bot Profiles v2: the clock of a unit where this bot uses no profile (keyed by the unit, timed by its defaults). */
  defaultsClockFor?(scopeId: string): Promise<ScopeClock>;
  /** The profiles this bot uses that enable the plugin. */
  listEnabledScopes(pluginId: string): Promise<EnabledPluginScope[]>;
}

/**
 * Plugin settings as plugins ask for them: by the `scopeId` they were given, which is a unit (a community or a group).
 * The unit is mapped to the Bot Profile this bot uses there (in the chat the current event or command is about, else
 * in the unit's root chat), and the PluginManager answers for that profile. Until Bot Profiles v2 is on, the map is the
 * identity. Where this bot uses no profile in the unit, the plugin is off and its config is empty.
 */
/** Plugin settings by the unit a plugin names: PluginScopeSettings, or the PluginManager itself where units are profiles. */
export interface UnitKeyedPluginSettings {
  isEnabled(pluginId: string, scopeId: string): Promise<boolean>;
  resolveConfig(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<{ config: Record<string, unknown> }>;
  setConfig(pluginId: string, scopeId: string, patch: Record<string, unknown>): Promise<void>;
  clockFor(scopeId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  listEnabledScopes(pluginId: string): Promise<EnabledPluginScope[]>;
}

/** Callers built before Bot Profiles v2 (tests, tools) pass the PluginManager: there a unit is its own profile. */
export function unitKeyedSettings(settings: ProfileKeyedPluginSettings | UnitKeyedPluginSettings): UnitKeyedPluginSettings {
  if ('setConfig' in settings) return settings;
  return {
    isEnabled: (pluginId, scopeId) => settings.isEnabled(pluginId, scopeId),
    resolveConfig: (pluginId, scopeId, actor) => settings.resolveConfig(pluginId, scopeId, actor),
    setConfig: async (pluginId, scopeId, patch) => {
      const current = (await settings.resolveConfig(pluginId, scopeId)).config;
      await settings.configure(pluginId, scopeId, { ...current, ...patch });
    },
    clockFor: (scopeId, context) => settings.clockFor(scopeId, context),
    listEnabledScopes: (pluginId) => settings.listEnabledScopes(pluginId)
  };
}

/**
 * The event's clock and language contexts are keyed by the unit the event is about. The PluginManager looks them up by
 * the profile it was asked for, so re-key them while it answers; otherwise a v2 profile would lose the chat's timezone
 * and language.
 */
function asProfile<T>(scopeId: string, profile: string, operation: () => T): T {
  if (profile === scopeId) return operation();
  const clock = currentScopeClockContext(scopeId);
  const text = configuredTextLocale(scopeId);
  const keyedClock = () => clock.scopeId ? withScopeClockContext({ ...clock, scopeId: profile, botProfileId: profile }, operation) : operation();
  return text ? withConfiguredTextLocale(profile, text.locale, text.fallbackLocales, keyedClock) : keyedClock();
}

export class PluginScopeSettings<S extends ProfileKeyedPluginSettings = ProfileKeyedPluginSettings> implements UnitKeyedPluginSettings {
  constructor(private readonly units: UnitResolver, private readonly settings: S) {}

  profilesMode() {
    return this.units.profilesMode();
  }

  async profileFor(scopeId: string, chatId?: string | undefined): Promise<string | null> {
    return chatId ? this.units.profileForUnit(scopeId, chatId) : this.units.profileInContext(scopeId);
  }

  async isEnabled(pluginId: string, scopeId: string, chatId?: string | undefined): Promise<boolean> {
    const profile = await this.profileFor(scopeId, chatId);
    return profile ? asProfile(scopeId, profile, () => this.settings.isEnabled(pluginId, profile)) : false;
  }

  async resolveConfig(pluginId: string, scopeId: string, actorIdentityId?: string | undefined): Promise<Awaited<ReturnType<S['resolveConfig']>>> {
    const profile = await this.profileFor(scopeId);
    if (profile) return await asProfile(scopeId, profile, () => this.settings.resolveConfig(pluginId, profile, actorIdentityId)) as Awaited<ReturnType<S['resolveConfig']>>;
    return { config: {}, sources: [] } as unknown as Awaited<ReturnType<S['resolveConfig']>>;
  }

  /** A plugin changing its own settings changes the Bot Profile this bot uses in the unit. */
  async setConfig(pluginId: string, scopeId: string, patch: Record<string, unknown>): Promise<void> {
    const profile = await this.profileFor(scopeId);
    if (!profile) throw new Error(`This bot uses no Bot Profile in ${scopeId}.`);
    await asProfile(scopeId, profile, async () => {
      const current = (await this.settings.resolveConfig(pluginId, profile)).config;
      await this.settings.configure(pluginId, profile, { ...current, ...patch });
    });
  }

  /**
   * Where the plugin is on, as plugins count: the units where this bot uses a profile that enables it. Until v2 these
   * are the enabled profiles themselves. Each unit is listed once.
   */
  async listEnabledScopes(pluginId: string): Promise<EnabledPluginScope[]> {
    const profiles = await this.settings.listEnabledScopes(pluginId);
    if (!(await this.units.profilesMode()).v2) return profiles;
    const byProfile = new Map(profiles.map((profile) => [profile.scopeId, profile]));
    const units = new Map<string, EnabledPluginScope>();
    // A unit is listed with the details of the profile in its root chat when that one enables the plugin.
    const chats = (await this.units.actingChats()).sort((a, b) => Number(b.isUnitRoot) - Number(a.isUnitRoot));
    for (const chat of chats) {
      const profile = byProfile.get(chat.botProfileId);
      if (!profile || !chat.unitId || units.has(chat.unitId)) continue;
      units.set(chat.unitId, { ...profile, scopeId: chat.unitId, name: chat.unitName ?? profile.name });
    }
    return [...units.values()];
  }

  /** The event context is looked up by the unit the plugin named, before the profile replaces it. */
  async clockFor(scopeId: string, context: ScopeClockContext = currentScopeClockContext(scopeId)): Promise<ScopeClock> {
    const profile = context.botProfileId && (await this.units.profilesMode()).v2 ? context.botProfileId : await this.profileFor(scopeId, context.groupWid);
    // v2: where this bot uses no profile in the unit, the unit id is no profile id; this bot's own defaults keep time.
    if (!profile && this.settings.defaultsClockFor && (await this.units.profilesMode()).v2) return this.settings.defaultsClockFor(scopeId);
    return this.settings.clockFor(profile ?? scopeId, profile && profile !== scopeId && context.scopeId ? { ...context, scopeId: profile } : context);
  }
}
