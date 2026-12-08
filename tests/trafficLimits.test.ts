import { describe, expect, it } from 'vitest';
import {
  GROUP_CONTROL_GOVERNOR_SETTING_KEY,
  groupControlGovernorPolicyFromSetting,
  PRIVATE_MESSAGE_SAFETY_SETTING_KEY,
  privateMessageSafetyPolicyFromSetting,
  RuntimeConfigService,
  validateRuntimeSettingValue
} from '../src/platform/config/configModel';
import { builtinControls, TRAFFIC_LIMITED_SETTING_KEYS } from '../src/platform/operatorConsole/controlCatalog/builtinControls';
import { TRAFFIC_CONTROL_LAYOUT, TRAFFIC_LIMIT_CONTROL_PREFIX } from '../src/platform/operatorConsole/trafficPolicy';
import { TRAFFIC_LIMIT_CEILING } from '../src/platform/transport/trafficLimitBounds';
import {
  DEFAULT_TRAFFIC_LIMITS,
  STRUCTURAL_TRAFFIC_LIMITS,
  TRAFFIC_LIMITS_SETTING_KEY,
  trafficLimitsFromSetting,
  validateTrafficLimitsSetting
} from '../src/platform/transport/trafficLimits';

// User, 12-08: "make these all configurable without code changes" (the traffic settings' lowest and highest values).
const DAY = 86_400_000;
const raised = { groupControlGovernor: { readsPerHour: { max: 3_600 }, mutationsPerHour: { max: 240 }, mutationsPerDay: { max: 1_600 } } };

describe('traffic limits', () => {
  it('default to the bounds the code had; only whole, timer-sized numbers stay fixed', () => {
    expect(DEFAULT_TRAFFIC_LIMITS.groupControlGovernor).toMatchObject({ readsPerHour: { min: 1, max: 1_800 }, mutationsPerHour: { min: 1, max: 120 },
      mutationsPerDay: { min: 1, max: 800 }, mutationSpacingMs: { min: 250, max: 60_000 } });
    expect(DEFAULT_TRAFFIC_LIMITS.privateMessageSafety).toMatchObject({ firstContactsPerDay: { min: 0, max: 20 }, privateSpacingMs: { min: 500, max: 60_000 } });
    expect(STRUCTURAL_TRAFFIC_LIMITS.groupControlGovernor.readsPerHour).toEqual({ min: 1, max: TRAFFIC_LIMIT_CEILING });
    expect(STRUCTURAL_TRAFFIC_LIMITS.groupControlGovernor.mutationSpacingMs).toEqual({ min: 1, max: TRAFFIC_LIMIT_CEILING });
    expect(STRUCTURAL_TRAFFIC_LIMITS.privateMessageSafety.firstContactsPerDay).toEqual({ min: 0, max: TRAFFIC_LIMIT_CEILING });
  });

  it('merge over the defaults; the bots keep the default for any bound they can’t use', () => {
    expect(trafficLimitsFromSetting(undefined)).toEqual(DEFAULT_TRAFFIC_LIMITS);
    const limits = trafficLimitsFromSetting(raised);
    expect(limits.groupControlGovernor).toMatchObject({ readsPerHour: { min: 1, max: 3_600 }, mutationsPerHour: { min: 1, max: 240 },
      mutationsPerDay: { min: 1, max: 1_600 }, mutationSpacingMs: DEFAULT_TRAFFIC_LIMITS.groupControlGovernor.mutationSpacingMs });
    for (const bounds of [{ max: -5 }, { max: 1.5 }, { max: 'many' }, { min: 5_000 }, { max: TRAFFIC_LIMIT_CEILING + 1 }]) {
      expect(trafficLimitsFromSetting({ groupControlGovernor: { readsPerHour: bounds } }).groupControlGovernor.readsPerHour, JSON.stringify(bounds))
        .toEqual(DEFAULT_TRAFFIC_LIMITS.groupControlGovernor.readsPerHour);
    }
    expect(trafficLimitsFromSetting({ elsewhere: {}, groupControlGovernor: { nothing: { max: 1 } } })).toEqual(DEFAULT_TRAFFIC_LIMITS);
    expect(trafficLimitsFromSetting('not an object')).toEqual(DEFAULT_TRAFFIC_LIMITS);
  });

  it('are saved only when every bound is usable and no lowest is above its highest', () => {
    expect(validateTrafficLimitsSetting(raised).groupControlGovernor.readsPerHour).toEqual({ min: 1, max: 3_600 });
    expect(() => validateTrafficLimitsSetting({ elsewhere: {} })).toThrow('unknown policy');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { nothing: { max: 1 } } })).toThrow('unknown setting');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { readsPerHour: { step: 1 } } })).toThrow('only min and max');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { readsPerHour: { max: 0 } } })).toThrow('from 1 to');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { readsPerHour: { max: TRAFFIC_LIMIT_CEILING + 1 } } })).toThrow('from 1 to');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { readsPerHour: { min: 2_000 } } })).toThrow('above the highest allowed (1800)');
    expect(() => validateTrafficLimitsSetting({ privateMessageSafety: { firstContactsPerDay: { max: -1 } } })).toThrow('from 0 to');
    expect(() => validateRuntimeSettingValue(TRAFFIC_LIMITS_SETTING_KEY, { groupControlGovernor: { readsPerHour: { min: 2_000 } } })).toThrow();
    expect(() => validateRuntimeSettingValue(TRAFFIC_LIMITS_SETTING_KEY, raised)).not.toThrow();
  });
});

describe('traffic settings within their limits', () => {
  it('are clamped into the account’s limits whenever a policy is read', () => {
    expect(groupControlGovernorPolicyFromSetting({ readsPerHour: 3_600 }).readsPerHour).toBe(1_800);
    expect(groupControlGovernorPolicyFromSetting({ readsPerHour: 3_600, mutationsPerHour: 240, mutationsPerDay: 1_600 }, trafficLimitsFromSetting(raised)))
      .toMatchObject({ readsPerHour: 3_600, mutationsPerHour: 240, mutationsPerDay: 1_600 });
    // A limit lowered below the saved value wins, both ways.
    const tighter = trafficLimitsFromSetting({ groupControlGovernor: { readsPerHour: { max: 500 }, mutationSpacingMs: { min: 5_000 } } });
    expect(groupControlGovernorPolicyFromSetting({ readsPerHour: 900, mutationSpacingMs: 2_000 }, tighter)).toMatchObject({ readsPerHour: 500, mutationSpacingMs: 5_000 });
    // Limits never make the policy contradict itself: the longest cooldown follows a raised first one.
    const longPause = trafficLimitsFromSetting({ groupControlGovernor: { baseCooldownMs: { min: 2_000_000 } } });
    expect(groupControlGovernorPolicyFromSetting({}, longPause)).toMatchObject({ baseCooldownMs: 2_000_000, maxCooldownMs: 2_000_000 });

    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 500 }).firstContactsPerDay).toBe(20);
    expect(privateMessageSafetyPolicyFromSetting({ firstContactsPerDay: 500 },
      trafficLimitsFromSetting({ privateMessageSafety: { firstContactsPerDay: { max: 500 } } })).firstContactsPerDay).toBe(500);
    const longThrottle = privateMessageSafetyPolicyFromSetting({},
      trafficLimitsFromSetting({ privateMessageSafety: { throttlePauseMs: { min: 2 * DAY, max: 2 * DAY } } }));
    expect(longThrottle.throttlePauseMs).toBe(2 * DAY);
    expect(longThrottle.maxThrottlePauseMs).toBeGreaterThanOrEqual(2 * DAY);
  });

  it('are saved as given when they make sense; the console checks them against the limits', () => {
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { readsPerHour: 3_600 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { readsPerHour: 0 })).toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { readsPerHour: 1.5 })).toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { baseCooldownMs: 1_000_000 }))
      .toThrow('maximum cooldown must be at least the base cooldown');
    expect(() => validateRuntimeSettingValue(PRIVATE_MESSAGE_SAFETY_SETTING_KEY, { firstContactsPerDay: 500 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(PRIVATE_MESSAGE_SAFETY_SETTING_KEY, { privateSpacingMs: 0 })).toThrow();
  });

  it('are read by the bots with the account’s limits, or the platform’s', async () => {
    const rows = (account: Record<string, unknown>, platform: Record<string, unknown> = {}) => ({
      runtimeSetting: {
        findUnique: async (input: { where: { whatsAppAccountId_key: { key: string } } }) => {
          const value = account[input.where.whatsAppAccountId_key.key];
          return value === undefined ? null : { valueJson: value };
        },
        findFirst: async (input: { where: { key: string } }) => {
          const value = platform[input.where.key];
          return value === undefined ? null : { valueJson: value };
        }
      }
    });
    const config = (db: ReturnType<typeof rows>) => new RuntimeConfigService(db as never, 'account-1', 'binding-1');
    const policy = { [GROUP_CONTROL_GOVERNOR_SETTING_KEY]: { readsPerHour: 3_600 }, [PRIVATE_MESSAGE_SAFETY_SETTING_KEY]: { firstContactsPerDay: 30 } };
    expect((await config(rows(policy)).groupControlGovernorPolicy()).readsPerHour).toBe(1_800);
    expect((await config(rows(policy)).privateMessageSafetyPolicy()).firstContactsPerDay).toBe(20);
    const accountLimits = { ...policy, [TRAFFIC_LIMITS_SETTING_KEY]: { ...raised, privateMessageSafety: { firstContactsPerDay: { max: 30 } } } };
    expect((await config(rows(accountLimits)).groupControlGovernorPolicy()).readsPerHour).toBe(3_600);
    expect((await config(rows(accountLimits)).privateMessageSafetyPolicy()).firstContactsPerDay).toBe(30);
    expect((await config(rows(policy, { [TRAFFIC_LIMITS_SETTING_KEY]: raised })).groupControlGovernorPolicy()).readsPerHour).toBe(3_600);
    // An unusable limits row never stops traffic: the defaults apply.
    expect((await config(rows({ ...policy, [TRAFFIC_LIMITS_SETTING_KEY]: 'broken' })).groupControlGovernorPolicy()).readsPerHour).toBe(1_800);
  });
});

describe('traffic limit controls', () => {
  const traffic = builtinControls.filter((control) => control.storage.kind === 'runtime-setting'
    && Object.hasOwn(TRAFFIC_LIMITED_SETTING_KEYS, control.storage.key) && control.schema.type === 'number');
  const limits = builtinControls.filter((control) => control.id.startsWith(TRAFFIC_LIMIT_CONTROL_PREFIX));

  it('offer a lowest and a highest allowed value for every traffic setting, each asking first', () => {
    expect(traffic).toHaveLength(30);
    expect(limits).toHaveLength(60);
    for (const control of traffic) {
      if (control.storage.kind !== 'runtime-setting') continue;
      const policy = TRAFFIC_LIMITED_SETTING_KEYS[control.storage.key]!;
      const defaults = (DEFAULT_TRAFFIC_LIMITS[policy] as Record<string, { min: number; max: number }>)[control.storage.path]!;
      expect(control.schema, control.id).toMatchObject({ min: defaults.min, max: defaults.max });
      for (const end of ['min', 'max'] as const) {
        const limit = limits.find((candidate) => candidate.id === `${TRAFFIC_LIMIT_CONTROL_PREFIX}${policy}.${control.storage.kind === 'runtime-setting' ? control.storage.path : ''}.${end}`);
        expect(limit, `${control.id} ${end}`).toMatchObject({
          storage: { kind: 'runtime-setting', key: TRAFFIC_LIMITS_SETTING_KEY, path: `${policy}.${control.storage.path}.${end}` },
          domain: control.domain,
          section: 'Traffic Limits',
          label: `${control.label}: ${end === 'min' ? 'lowest' : 'highest'} allowed`,
          defaultValue: defaults[end],
          dangerous: true,
          confirmation: { required: true },
          schema: { type: 'number', min: defaults.min === 0 ? 0 : 1, max: TRAFFIC_LIMIT_CEILING },
          ui: control.ui
        });
      }
    }
    expect(limits.find((control) => control.id.endsWith('groupControlGovernor.readsPerHour.max'))?.description).toContain('Default: 1800.');
    expect(limits.find((control) => control.id.endsWith('groupControlGovernor.mutationSpacingMs.max'))?.description).toContain('Default: 1 min.');
  });

  it('sit on the traffic page in two collapsed groups of their own', () => {
    const groups = TRAFFIC_CONTROL_LAYOUT.groups.filter((group) => group.ids.some((id) => id.startsWith(TRAFFIC_LIMIT_CONTROL_PREFIX)));
    expect(groups.map((group) => group.title)).toEqual(['Limits: group changes and lookups', 'Limits: messages']);
    for (const group of groups) expect(group).toMatchObject({ collapsed: true, description: expect.stringContaining('asks first') });
    expect(groups.flatMap((group) => group.ids).sort()).toEqual(limits.map((control) => control.id).sort());
  });
});
