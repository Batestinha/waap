/** Settings renamed when the plugin source became WABS. Stored and deployed configuration may still use the former names. */
export const FORMER_SETTING_NAMES = {
  PLUGIN_OFFICIAL_REGISTRY_URL: 'WABS_INDEX_URL',
  PLUGIN_DISABLE_OFFICIAL_REGISTRY: 'WABS_DISABLED',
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
  return result as T;
}
