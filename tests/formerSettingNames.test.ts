import { describe, expect, it } from 'vitest';
import { withCurrentSettingNames } from '../src/platform/config/formerSettingNames';

describe('former WABS setting names', () => {
  it('copies a former setting to its current name', () => {
    expect(withCurrentSettingNames({
      PLUGIN_OFFICIAL_REGISTRY_URL: 'https://wabs.example.test/index.json',
      PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'true',
      PLUGIN_REGISTRY_INDEX_PATHS: './a.json'
    })).toMatchObject({
      WABS_INDEX_URL: 'https://wabs.example.test/index.json',
      WABS_DISABLED: 'true',
      PLUGIN_SOURCE_INDEX_PATHS: './a.json'
    });
  });

  it('prefers the current name', () => {
    expect(withCurrentSettingNames({
      WABS_DISABLED: 'false',
      PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'true'
    }).WABS_DISABLED).toBe('false');
  });
});
