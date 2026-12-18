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
  defaultsClockFor?(unitId: string): Promise<ScopeClock>;
  /** The profiles this bot uses that enable the plugin. */
  listEnabledScopes(pluginId: string): Promise<EnabledPluginScope[]>;
}

/**
 * Plugin settings as plugins ask for them: by the `unitId` they were given, which is a unit (a community or a group).
 * The unit is mapped to the Bot Profile this bot uses there (in the chat the current event or command is about, else
 * in the unit's root chat), and the PluginManager answers for that profile. Where this bot uses no profile in the unit, the plugin is off and its config is empty.
 */
/** Plugin settings by the unit a plugin names: PluginScopeSettings, or the PluginManager itself where units are profiles. */
export type EnabledPluginUnit = EnabledPluginScope & { unitId: string };
export interface UnitKeyedPluginSettings {
  isEnabled(pluginId: string, unitId: string): Promise<boolean>;
  resolveConfig(pluginId: string, unitId: string, actorIdentityId?: string | undefined): Promise<{ config: Record<string, unknown> }>;
  setConfig(pluginId: string, unitId: string, patch: Record<string, unknown>): Promise<void>;
  clockFor(unitId: string, context?: ScopeClockContext): Promise<ScopeClock>;
  listEnabledScopes(pluginId: string): Promise<EnabledPluginUnit[]>;
}

/**
 * The event's clock and language contexts are keyed by the unit the event is about. The PluginManager looks them up by
 * the profile it was asked for, so re-key them while it answers; otherwise a v2 profile would lose the chat's timezone
 * and language.
 */
function asProfile<T>(unitId: string, profile: string, operation: () => T): T {
  if (profile === unitId) return operation();
  const clock = currentScopeClockContext(unitId);
  const text = configuredTextLocale(unitId);
  const keyedClock = () => clock.unitId ? withScopeClockContext({ ...clock, unitId: profile, botProfileId: profile }, operation) : operation();
  return text ? withConfiguredTextLocale(profile, text.locale, text.fallbackLocales, keyedClock) : keyedClock();
}

export class PluginScopeSettings<S extends ProfileKeyedPluginSettings = ProfileKeyedPluginSettings> implements UnitKeyedPluginSettings {
  constructor(private readonly units: UnitResolver, private readonly settings: S) {}

  async profileFor(unitId: string, chatId?: string | undefined): Promise<string | null> {
    return chatId ? this.units.profileForUnit(unitId, chatId) : this.units.profileInContext(unitId);
  }

  async isEnabled(pluginId: string, unitId: string, chatId?: string | undefined): Promise<boolean> {
    const profile = await this.profileFor(unitId, chatId);
    return profile ? asProfile(unitId, profile, () => this.settings.isEnabled(pluginId, profile)) : false;
  }

  async resolveConfig(pluginId: string, unitId: string, actorIdentityId?: string | undefined): Promise<Awaited<ReturnType<S['resolveConfig']>>> {
    const profile = await this.profileFor(unitId);
    if (profile) return await asProfile(unitId, profile, () => this.settings.resolveConfig(pluginId, profile, actorIdentityId)) as Awaited<ReturnType<S['resolveConfig']>>;
    return { config: {}, sources: [] } as unknown as Awaited<ReturnType<S['resolveConfig']>>;
  }

  /** A plugin changing its own settings changes the Bot Profile this bot uses in the unit. */
  async setConfig(pluginId: string, unitId: string, patch: Record<string, unknown>): Promise<void> {
    const profile = await this.profileFor(unitId);
    if (!profile) throw new Error(`This bot uses no Bot Profile in ${unitId}.`);
    await asProfile(unitId, profile, async () => {
      const current = (await this.settings.resolveConfig(pluginId, profile)).config;
      await this.settings.configure(pluginId, profile, { ...current, ...patch });
    });
  }

  /**
   * Where the plugin is on, as plugins count: the units where this bot uses a profile that enables it. Until v2 these
   * are the enabled profiles themselves. Each unit is listed once.
   */
  async listEnabledScopes(pluginId: string): Promise<EnabledPluginUnit[]> {
    const profiles = await this.settings.listEnabledScopes(pluginId);

    const byProfile = new Map(profiles.map((profile) => [profile.profileId, profile]));
    const units = new Map<string, EnabledPluginUnit>();
    // A unit is listed with the details of the profile in its root chat when that one enables the plugin.
    const chats = (await this.units.actingChats()).sort((a, b) => Number(b.isUnitRoot) - Number(a.isUnitRoot));
    for (const chat of chats) {
      const profile = byProfile.get(chat.botProfileId);
      if (!profile || !chat.unitId || units.has(chat.unitId)) continue;
      units.set(chat.unitId, { ...profile, unitId: chat.unitId, name: chat.unitName ?? profile.name });
    }
    return [...units.values()];
  }

  /** The event context is looked up by the unit the plugin named, before the profile replaces it. */
  async clockFor(unitId: string, context: ScopeClockContext = currentScopeClockContext(unitId)): Promise<ScopeClock> {
    const profile = context.botProfileId ? context.botProfileId : await this.profileFor(unitId, context.groupWid);
    // v2: where this bot uses no profile in the unit, the unit id is no profile id; this bot's own defaults keep time.
    if (!profile && this.settings.defaultsClockFor) return this.settings.defaultsClockFor(unitId);
    if (!profile) throw new Error('No profile is bound to this unit.');
    return this.settings.clockFor(profile, profile && profile !== unitId && context.unitId ? { ...context, unitId: profile } : context);
  }
}
