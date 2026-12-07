/**
 * Env-vs-RuntimeBindingConfig drift for the keys that decide an account's platform roles.
 *
 * The release launcher picks the MFA and Workspace connector overlays from the account's env file,
 * while the runtime takes these keys from its RuntimeBindingConfig row when the row has them
 * (loadConfigWithDbOverrides), and the console's boot start reads START_ON_OPERATOR_CONSOLE_BOOT
 * from the row. When the two disagree, a role silently goes missing or a retired bot starts.
 *
 * The comparison is on effective values: a key absent from the row is no override, and a key
 * absent from env counts as its default. Only key names leave this module, never values.
 */
export const BINDING_CONFIG_DRIFT_DEFAULTS: Readonly<Record<string, string>> = Object.freeze({
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: '5',
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: '60',
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: '600',
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: '2500',
  WORKSPACE_CONNECTOR_BASE_URL: '',
  WORKSPACE_CONNECTOR_OIDC_ISSUER: '',
  WORKSPACE_CONNECTOR_OIDC_AUDIENCE: '',
  WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: '',
  WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE: '',
  WORKSPACE_CONNECTOR_INSTALLATION_ID: '',
  WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED: 'false',
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE: '',
  TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID: '',
  TOPOMARE_CHATARCHIVE_MODE: 'off',
  TOPOMARE_CHATARCHIVE_PUBLIC_URL: '',
  WABP_ARCHIVE_PUBLIC_URL: '',
  TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID: '',
  TOPOMARE_CHATARCHIVE_SCOPE_IDS: '',
  EVENT_CALENDAR_PUBLICATION_MODE: 'legacy',
  PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
  ACCOUNT_RUNTIME_HOST_PORT: '',
  START_ON_OPERATOR_CONSOLE_BOOT: 'false'
});

/** Keys only the console reads; a runtime cannot see them in its own environment. */
export const CONSOLE_ONLY_DRIFT_KEYS: ReadonlySet<string> = new Set(['START_ON_OPERATOR_CONSOLE_BOOT']);

/** BotSetting key under which a runtime records its own drift for the console's account card. */
export const bindingConfigDriftSettingKey = (runtimeBindingId: string) => `runtime.bindingConfigDrift.${runtimeBindingId}`;

function normalize(value: unknown): string {
  if (typeof value === 'boolean') return value ? 'true' : 'false';
  if (value === null || value === undefined) return '';
  return String(value).trim();
}

/** Sorted names of the keys whose row value differs from the env's effective value. */
export function bindingConfigDrift(
  env: Readonly<Record<string, string | undefined>>,
  row: unknown,
  options: { skip?: ReadonlySet<string> | undefined } = {}
): string[] {
  if (!row || typeof row !== 'object' || Array.isArray(row)) return [];
  const overrides = row as Record<string, unknown>;
  const drifted: string[] = [];
  for (const [key, fallback] of Object.entries(BINDING_CONFIG_DRIFT_DEFAULTS)) {
    if (options.skip?.has(key) || !Object.hasOwn(overrides, key)) continue;
    const effectiveEnv = Object.hasOwn(env, key) && env[key] !== undefined ? env[key] : fallback;
    if (normalize(overrides[key]) !== normalize(effectiveEnv)) drifted.push(key);
  }
  return drifted.sort();
}

export function bindingConfigDriftMessage(runtimeBindingId: string, keys: readonly string[]): string {
  const how = ['for the MFA keys: image_manifest.py mfa-runtime-config-sync'];
  if (keys.includes('START_ON_OPERATOR_CONSOLE_BOOT')) {
    how.push('for START_ON_OPERATOR_CONSOLE_BOOT: switch "Start with the console" off and on again, which saves both');
  }
  return `Runtime binding ${runtimeBindingId}: its env file and RuntimeBindingConfig row disagree on ${keys.join(', ')}. `
    + 'The runtime would follow the row while the release launcher follows the env. Make them agree '
    + `(${how.join('; ')}) before starting it.`;
}
