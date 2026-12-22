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
const raised = { groupControlGovernor: { lookupBurst: { max: 40 }, changeBurst: { max: 16 }, lookupIntervalMs: { min: 1_000 } } };

describe('traffic limits', () => {
  it('default to the bounds the code had; only whole, timer-sized numbers stay fixed', () => {
    expect(DEFAULT_TRAFFIC_LIMITS.groupControlGovernor).toMatchObject({ lookupBurst: { min: 1, max: 20 }, changeBurst: { min: 1, max: 8 },
      lookupIntervalMs: { min: 2_500, max: 3_600_000 }, mutationSpacingMs: { min: 1_000, max: 60_000 } });
    expect(DEFAULT_TRAFFIC_LIMITS.privateMessageSafety).toMatchObject({ newPersonBurst: { min: 0, max: 6 }, privateSpacingMs: { min: 1_000, max: 60_000 } });
    expect(STRUCTURAL_TRAFFIC_LIMITS.groupControlGovernor.lookupBurst).toEqual({ min: 1, max: TRAFFIC_LIMIT_CEILING });
    expect(STRUCTURAL_TRAFFIC_LIMITS.groupControlGovernor.mutationSpacingMs).toEqual({ min: 1, max: TRAFFIC_LIMIT_CEILING });
    expect(STRUCTURAL_TRAFFIC_LIMITS.privateMessageSafety.newPersonBurst).toEqual({ min: 0, max: TRAFFIC_LIMIT_CEILING });
  });

  it('merge over the defaults; the bots keep the default for any bound they can’t use', () => {
    expect(trafficLimitsFromSetting(undefined)).toEqual(DEFAULT_TRAFFIC_LIMITS);
    const limits = trafficLimitsFromSetting(raised);
    expect(limits.groupControlGovernor).toMatchObject({ lookupBurst: { min: 1, max: 40 }, changeBurst: { min: 1, max: 16 },
      lookupIntervalMs: { min: 1_000, max: 3_600_000 }, mutationSpacingMs: DEFAULT_TRAFFIC_LIMITS.groupControlGovernor.mutationSpacingMs });
    for (const bounds of [{ max: -5 }, { max: 1.5 }, { max: 'many' }, { min: 50 }, { max: TRAFFIC_LIMIT_CEILING + 1 }]) {
      expect(trafficLimitsFromSetting({ groupControlGovernor: { lookupBurst: bounds } }).groupControlGovernor.lookupBurst, JSON.stringify(bounds))
        .toEqual(DEFAULT_TRAFFIC_LIMITS.groupControlGovernor.lookupBurst);
    }
    // Limits of the hourly and daily budgets (before 12-09) are ignored.
    expect(trafficLimitsFromSetting({ groupControlGovernor: { readsPerHour: { max: 3_600 } } })).toEqual(DEFAULT_TRAFFIC_LIMITS);
    expect(trafficLimitsFromSetting({ elsewhere: {}, groupControlGovernor: { nothing: { max: 1 } } })).toEqual(DEFAULT_TRAFFIC_LIMITS);
    expect(trafficLimitsFromSetting('not an object')).toEqual(DEFAULT_TRAFFIC_LIMITS);
  });

  it('are saved only when every bound is usable and no lowest is above its highest', () => {
    expect(validateTrafficLimitsSetting(raised).groupControlGovernor.lookupBurst).toEqual({ min: 1, max: 40 });
    // A saved row may still hold limits of the retired budgets: they are dropped, not refused.
    expect(validateTrafficLimitsSetting({ ...raised, groupControlGovernor: { ...raised.groupControlGovernor, readsPerHour: { max: 3_600 } } }).groupControlGovernor)
      .not.toHaveProperty('readsPerHour');
    expect(() => validateTrafficLimitsSetting({ elsewhere: {} })).toThrow('unknown policy');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { nothing: { max: 1 } } })).toThrow('unknown setting');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { lookupBurst: { step: 1 } } })).toThrow('only min and max');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { lookupBurst: { max: 0 } } })).toThrow('from 1 to');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { lookupBurst: { max: TRAFFIC_LIMIT_CEILING + 1 } } })).toThrow('from 1 to');
    expect(() => validateTrafficLimitsSetting({ groupControlGovernor: { lookupBurst: { min: 30 } } })).toThrow('above the highest allowed (20)');
    expect(() => validateTrafficLimitsSetting({ privateMessageSafety: { newPersonBurst: { max: -1 } } })).toThrow('from 0 to');
    expect(() => validateRuntimeSettingValue(TRAFFIC_LIMITS_SETTING_KEY, { groupControlGovernor: { lookupBurst: { min: 30 } } })).toThrow();
    expect(() => validateRuntimeSettingValue(TRAFFIC_LIMITS_SETTING_KEY, raised)).not.toThrow();
  });
});

describe('traffic settings within their limits', () => {
  it('are clamped into the account’s limits whenever a policy is read', () => {
    expect(groupControlGovernorPolicyFromSetting({ lookupBurst: 40 }).lookupBurst).toBe(20);
    expect(groupControlGovernorPolicyFromSetting({ lookupBurst: 40, changeBurst: 16, lookupIntervalMs: 1_000 }, trafficLimitsFromSetting(raised)))
      .toMatchObject({ lookupBurst: 40, changeBurst: 16, lookupIntervalMs: 1_000 });
    // A limit lowered below the saved value wins, both ways.
    const tighter = trafficLimitsFromSetting({ groupControlGovernor: { lookupBurst: { max: 5 }, mutationSpacingMs: { min: 5_000 } } });
    expect(groupControlGovernorPolicyFromSetting({ lookupBurst: 10, mutationSpacingMs: 2_000 }, tighter)).toMatchObject({ lookupBurst: 5, mutationSpacingMs: 5_000 });
    // Limits never make the policy contradict itself: the longest cooldown follows a raised first one.
    const longPause = trafficLimitsFromSetting({ groupControlGovernor: { baseCooldownMs: { min: 7_200_000, max: 7_200_000 } } });
    expect(groupControlGovernorPolicyFromSetting({}, longPause)).toMatchObject({ baseCooldownMs: 7_200_000, maxCooldownMs: 7_200_000 });
    // User 12-09: the first pause after a rate limit is at least 5 minutes; an old saved 60 s is raised to it.
    expect(groupControlGovernorPolicyFromSetting({ baseCooldownMs: 60_000 })).toMatchObject({ baseCooldownMs: 300_000 });

    expect(privateMessageSafetyPolicyFromSetting({ privateBurst: 500 }).privateBurst).toBe(20);
    expect(privateMessageSafetyPolicyFromSetting({ privateBurst: 500 },
      trafficLimitsFromSetting({ privateMessageSafety: { privateBurst: { max: 500 } } })).privateBurst).toBe(500);
    const longThrottle = privateMessageSafetyPolicyFromSetting({},
      trafficLimitsFromSetting({ privateMessageSafety: { throttlePauseMs: { min: 2 * DAY, max: 2 * DAY } } }));
    expect(longThrottle.throttlePauseMs).toBe(2 * DAY);
    expect(longThrottle.maxThrottlePauseMs).toBeGreaterThanOrEqual(2 * DAY);
  });

  it('are saved as given when they make sense; the console checks them against the limits', () => {
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { lookupBurst: 40 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { lookupBurst: 0 })).toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { lookupBurst: 1.5 })).toThrow();
    // A row saved with the retired budgets still saves when one of its other values changes.
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { mutationsPerHour: 60, readSpacingMs: 2_000 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(PRIVATE_MESSAGE_SAFETY_SETTING_KEY, { firstContactsPerDay: 3, privateSpacingMs: 3_000 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(GROUP_CONTROL_GOVERNOR_SETTING_KEY, { baseCooldownMs: 5_000_000 }))
      .toThrow('maximum cooldown must be at least the base cooldown');
    expect(() => validateRuntimeSettingValue(PRIVATE_MESSAGE_SAFETY_SETTING_KEY, { privateBurst: 500 })).not.toThrow();
    expect(() => validateRuntimeSettingValue(PRIVATE_MESSAGE_SAFETY_SETTING_KEY, { privateSpacingMs: 0 })).toThrow();
  });

  it('use platform-wide limits even when account overrides remain', async () => {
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
    const policy = { [GROUP_CONTROL_GOVERNOR_SETTING_KEY]: { lookupBurst: 40 }, [PRIVATE_MESSAGE_SAFETY_SETTING_KEY]: { privateBurst: 30 } };
    expect((await config(rows({},policy)).groupControlGovernorPolicy()).lookupBurst).toBe(20);
    expect((await config(rows({},policy)).privateMessageSafetyPolicy()).privateBurst).toBe(20);
    const accountLimits = { ...policy, [TRAFFIC_LIMITS_SETTING_KEY]: { ...raised, privateMessageSafety: { privateBurst: { max: 30 } } } };
    expect((await config(rows({},accountLimits)).groupControlGovernorPolicy()).lookupBurst).toBe(40);
    expect((await config(rows({},accountLimits)).privateMessageSafetyPolicy()).privateBurst).toBe(30);
    expect((await config(rows({}, { ...policy, [TRAFFIC_LIMITS_SETTING_KEY]: raised })).groupControlGovernorPolicy()).lookupBurst).toBe(40);
    // An unusable limits row never stops traffic: the defaults apply.
    expect((await config(rows({}, { ...policy, [TRAFFIC_LIMITS_SETTING_KEY]: 'broken' })).groupControlGovernorPolicy()).lookupBurst).toBe(20);
  });
});

describe('traffic limit controls', () => {
  const traffic = builtinControls.filter((control) => control.storage.kind === 'runtime-setting'
    && Object.hasOwn(TRAFFIC_LIMITED_SETTING_KEYS, control.storage.key) && control.schema.type === 'number');
  const limits = builtinControls.filter((control) => control.id.startsWith(TRAFFIC_LIMIT_CONTROL_PREFIX));

  it('offer a lowest and a highest allowed value for every traffic setting, each asking first', () => {
    // 12-09: + media downloads, read receipts and typing (one every, at once).
    expect(traffic).toHaveLength(47);
    expect(limits).toHaveLength(94);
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
    expect(limits.find((control) => control.id.endsWith('groupControlGovernor.lookupBurst.max'))?.description).toContain('Default: 20.');
    expect(limits.find((control) => control.id.endsWith('groupControlGovernor.mutationSpacingMs.max'))?.description).toContain('Default: 1 min.');
  });

  it('sit on the traffic page in two collapsed groups of their own', () => {
    const groups = TRAFFIC_CONTROL_LAYOUT.groups.filter((group) => group.ids.some((id) => id.startsWith(TRAFFIC_LIMIT_CONTROL_PREFIX)));
    expect(groups.map((group) => group.title)).toEqual(['Limits: group changes and lookups', 'Limits: messages']);
    for (const group of groups) expect(group).toMatchObject({ collapsed: true, description: expect.stringContaining('asks first') });
    expect(groups.flatMap((group) => group.ids).sort()).toEqual(limits.map((control) => control.id).sort());
  });
});
