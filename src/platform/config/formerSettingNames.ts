import { DEFAULT_WAAPS_INDEX_URL } from '../pluginRuntime/manager/waapsIndex';

/** Settings renamed when the plugin source became waaps. Stored and deployed configuration may still use the former names. */
export const FORMER_SETTING_NAMES = {
  WABS_INDEX_URL: 'WAAPS_INDEX_URL',
  WABS_DISABLED: 'WAAPS_DISABLED',
  PLUGIN_OFFICIAL_REGISTRY_URL: 'WAAPS_INDEX_URL',
  PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'WAAPS_DISABLED',
  PLUGIN_REGISTRY_INDEX_PATHS: 'PLUGIN_SOURCE_INDEX_PATHS'
} as const;

/** Copies a former setting to its current name unless the current name is already set. */
export function withCurrentSettingNames<T extends Record<string, unknown>>(input: T): T {
  const result: Record<string, unknown> = { ...input };
  for (const [former, current] of Object.entries(FORMER_SETTING_NAMES)) {
    if (result[former] !== undefined && (result[current] === undefined || result[current] === '')) {
      result[current] = result[former];
    }
  }
  if (result.WAAPS_INDEX_URL === 'https://batestinha.github.io/wabs/index.json') {
    result.WAAPS_INDEX_URL = DEFAULT_WAAPS_INDEX_URL;
  }
  return result as T;
}
