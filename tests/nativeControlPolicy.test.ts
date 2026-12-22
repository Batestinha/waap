import { describe, expect, it } from 'vitest';
import { builtinControls } from '../src/platform/operatorConsole/controlCatalog';
import { NATIVE_CONTROL_POLICY_SETTING_KEY, validateRuntimeSettingValue } from '../src/platform/config/configModel';
import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';
import { NATIVE_CONTROL_IDS } from '../src/platform/operatorConsole/trafficPolicy';
import {
  DEFAULT_NATIVE_CONTROL_POLICY,
  NATIVE_CONTROL_TYPES,
  nativeControlPolicyFromSetting,
  nativeControlType
} from '../src/platform/whatsappControls/nativeControlPolicy';

describe('per-account native control setting', () => {
  it('turns every control type on unless an operator turned it off', () => {
    expect(nativeControlPolicyFromSetting(undefined)).toEqual(DEFAULT_NATIVE_CONTROL_POLICY);
    expect(Object.values(DEFAULT_NATIVE_CONTROL_POLICY).every(Boolean)).toBe(true);
    expect(nativeControlPolicyFromSetting({ list: false })).toEqual({ ...DEFAULT_NATIVE_CONTROL_POLICY, list: false });
  });

  it('refuses unknown keys and non-boolean values when saved', () => {
    expect(() => validateRuntimeSettingValue(NATIVE_CONTROL_POLICY_SETTING_KEY, { lists: false })).toThrow();
    expect(() => validateRuntimeSettingValue(NATIVE_CONTROL_POLICY_SETTING_KEY, { list: 'off' })).toThrow();
    expect(() => validateRuntimeSettingValue(NATIVE_CONTROL_POLICY_SETTING_KEY, { list: false, form: true })).not.toThrow();
  });

  it('names the control type of every native prompt the engine builds', () => {
    expect(nativeControlType({ prompt: { kind: 'buttons' }, confirmation: true })).toBe('confirmation');
    expect(nativeControlType({ prompt: { kind: 'inline-form' } })).toBe('form');
    expect(nativeControlType({ prompt: { kind: 'list' } })).toBe('list');
    expect(nativeControlType({ prompt: { kind: 'carousel' } })).toBe('carousel');
    expect(nativeControlType({ prompt: { kind: 'buttons' } })).toBe('buttons');
  });

  it('offers one account toggle per type on the Delivery page', () => {
    for (const type of NATIVE_CONTROL_TYPES) {
      expect(builtinControls.find((control) => control.id === 'runtime.transport.nativeControls.' + type), type).toMatchObject({
        storage: { kind: 'runtime-setting', key: NATIVE_CONTROL_POLICY_SETTING_KEY, path: type },
        domain: 'whatsapp-accounts-providers',
        schema: { type: 'boolean' },
        defaultValue: true
      });
    }
    const layout = workspacePresentation({ pages: [{ id: 'group-control-traffic' }] } as never);
    expect(layout.pages.find(page => page.id === 'message-formats')).toMatchObject({
      path: '/accounts/message-formats', routeAliases: [{ path: '/platform/message-formats' }], controlFilter: { ids: NATIVE_CONTROL_IDS }
    });
  });
});
