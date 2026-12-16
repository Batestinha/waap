import { describe, expect, it } from 'vitest';
import { withCurrentSettingNames } from '../src/platform/config/formerSettingNames';

describe('former WABS setting names', () => {
  it('copies a former setting to its current name', () => {
    expect(withCurrentSettingNames({
      PLUGIN_OFFICIAL_REGISTRY_URL: 'https://wabs.example.test/index.json',
      PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'true',
      PLUGIN_REGISTRY_INDEX_PATHS: './a.json'
    })).toMatchObject({
      WAAPS_INDEX_URL: 'https://wabs.example.test/index.json',
      WAAPS_DISABLED: 'true',
      PLUGIN_SOURCE_INDEX_PATHS: './a.json'
    });
  });

  it('moves only the official default and preserves explicit custom sources', () => {
    expect(withCurrentSettingNames({ WABS_INDEX_URL: 'https://batestinha.github.io/wabs/index.json' }))
      .toMatchObject({ WAAPS_INDEX_URL: 'https://batestinha.github.io/waaps/index.json' });
    expect(withCurrentSettingNames({ WABS_INDEX_URL: 'https://example.test/a', PLUGIN_OFFICIAL_REGISTRY_URL: 'https://example.test/b' }))
      .toMatchObject({ WAAPS_INDEX_URL: 'https://example.test/a' });
    expect(withCurrentSettingNames({ WABS_DISABLED: true, WAAPS_DISABLED: false }).WAAPS_DISABLED).toBe(false);
  });
  it('prefers the current name', () => {
    expect(withCurrentSettingNames({
      WAAPS_DISABLED: 'false',
      PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'true'
    }).WAAPS_DISABLED).toBe('false');
  });
});
