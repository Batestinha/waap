import { chatArchiveNoticeTemplateSchema, chatArchiveNoticeUrlSchema } from '../chatArchive/chatArchiveNoticeTemplate';
import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import { ConfigRestartRequirement } from '@prisma/client';
import { prisma } from '../db/prisma';
import { loadRuntimeEnv } from './env';
import { withCurrentSettingNames } from './formerSettingNames';
import { appConfigSchema, type AppConfig, parseAppConfigEnv, parseAppConfigInput } from './runtimeConfig';
import type { ChatArchivePolicy } from '../chatArchive';
import {
  TRANSPORT_METHOD_NAME_SET,
  transportMethodPolicyConfigurable,
  type TransportMethodName,
  type TransportProviderId
} from '../transport/capabilities';
import type { TransportProviderMethodPolicy } from '../transport/methodPolicy';
import {
  DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
  GROUP_CONTROL_BUDGET_KEYS,
  GROUP_CONTROL_PACE_KEYS,
  RETIRED_GROUP_CONTROL_POLICY_KEYS,
  validatePolicy as validateGroupControlGovernorPolicy,
  type GroupControlGovernorPolicy
} from '../transport/groupControlGovernor';
import {
  DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
  HUMAN_PACE_PRIVATE_KEYS,
  PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES,
  RETIRED_PRIVATE_MESSAGE_SAFETY_POLICY_KEYS,
  presetForPrivatePolicy,
  validatePrivateMessageSafetyPolicy,
  type PrivateMessageSafetyPolicy
} from '../transport/privateMessageSafety';
import {
  clampToTrafficLimits,
  DEFAULT_TRAFFIC_LIMITS,
  STRUCTURAL_TRAFFIC_LIMITS,
  TRAFFIC_LIMITS_SETTING_KEY,
  trafficLimitsFromSetting,
  validateTrafficLimitsSetting,
  type TrafficLimits
} from '../transport/trafficLimits';
import { nativeControlPolicyFromSetting, type NativeControlPolicy } from '../whatsappControls/nativeControlPolicy';

export const CHAT_ARCHIVE_POLICY_SETTING_KEY = 'chatArchive.policy';
export const GROUP_CONTROL_GOVERNOR_SETTING_KEY = 'transport.groupControlGovernor';
export const PRIVATE_MESSAGE_SAFETY_SETTING_KEY = 'transport.privateMessageSafety';
export const READ_RECEIPT_POLICY_SETTING_KEY = 'transport.readReceipts';
export const NATIVE_CONTROL_POLICY_SETTING_KEY = 'transport.nativeControls';

export type GroupReadReceiptMode = 'none' | 'scoped' | 'all';
export type PrivateReadReceiptMode = 'none' | 'scoped-members' | 'all';

export interface ReadReceiptPolicy {
  groups: GroupReadReceiptMode;
  privateChats: PrivateReadReceiptMode;
}

export const DEFAULT_READ_RECEIPT_POLICY: Readonly<ReadReceiptPolicy> = Object.freeze({
  groups: 'scoped',
  privateChats: 'scoped-members'
});

export const TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS = [
  'TOPOMARE_MFA_WHATSAPP_CONFIG_GID',
  'TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE',
  'TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE',
  'TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE',
  'TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT',
  'TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS',
  'TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS'
] as const satisfies readonly (keyof AppConfig)[];

export const RUNTIME_BINDING_BOOTSTRAP_KEYS = [
  'WA_AUTH_STRATEGY',
  'WA_LOCAL_AUTH_PATH',
  'WA_LINK_METHOD',
  'WA_PAIRING_PHONE_NUMBER',
  'WA_PAIRING_CODE_SHOW_NOTIFICATION',
  'WA_PAIRING_CODE_INTERVAL_MS',
  'WA_PRIMARY_TRANSPORT_PROVIDER',
  'WA_WHATSMEOW_DAEMON_URL',
  'WA_WHATSMEOW_DAEMON_COMMAND',
  'WA_WHATSMEOW_STORE_DSN',
  'WA_BAILEYS_AUTH_PATH',
  'WA_WEB_FEATURE_IDLE_TIMEOUT_MS',
  'WA_WEB_FEATURE_START_TIMEOUT_MS',
  'WA_TRANSPORT_RAW_ERROR_LOG',
  'WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES',
  'WA_REMOTE_AUTH_STORE_MODULE',
  'WA_REMOTE_AUTH_BACKUP_INTERVAL_MS',
  'WA_BAILEYS_PASSKEY_SIGNER_MODULE',
  'PUPPETEER_EXECUTABLE_PATH',
  'PUPPETEER_ARGS',
  'MEDIA_STORAGE_DIR',
  'PLUGIN_INSTALL_DIR',
  'PLUGIN_DATABASE_DIR',
  'WABS_INDEX_URL',
  'WABS_DISABLED',
  'PLUGIN_SOURCE_INDEX_PATHS',
  'PLUGIN_ALLOW_LOCAL_DEV',
  'PLUGIN_MAX_PACKAGE_BYTES',
  'PIWIGO_GALLERY_DEFAULT_BASE_URL',
  'TOPOMARE_OIDC_ISSUER',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE',
  'TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE',
  'TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_AUDIENCE',
  'TOPOMARE_REGISTRATION_PROVISIONER_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_MODE',
  'TOPOMARE_CHATARCHIVE_PUBLIC_URL',
  'WABP_ARCHIVE_PUBLIC_URL',
  'TOPOMARE_CHATARCHIVE_SERVICE_OIDC_CLIENT_ID',
  'TOPOMARE_CHATARCHIVE_SCOPE_IDS',
  'TOPOMARE_WABP_PROVIDER_NAMESPACE',
  'TOPOMARE_PIWIGO_PROVIDER_NAMESPACE',
  'PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE',
  'EVENT_CALENDAR_PUBLICATION_MODE',
  'WORKSPACE_CONNECTOR_BASE_URL',
  'WORKSPACE_CONNECTOR_OIDC_ISSUER',
  'WORKSPACE_CONNECTOR_OIDC_AUDIENCE',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_ID',
  'WORKSPACE_CONNECTOR_OIDC_CLIENT_SECRET_FILE',
  'WORKSPACE_CONNECTOR_INSTALLATION_ID',
  'WORKSPACE_CONNECTOR_DELIVERY_POLL_ENABLED',
  ...TOPOMARE_MFA_RUNTIME_BINDING_CONFIG_KEYS
] as const satisfies readonly (keyof AppConfig)[];

export const PLATFORM_BOOTSTRAP_KEYS = [
  'NODE_ENV',
  'DATABASE_URL',
  'REDIS_URL',
  'WHATSAPP_SESSION_ID',
  'RUNTIME_BINDING_ID',
  'WHATSAPP_ACCOUNT_ID',
  'ACCOUNT_RUNTIME_HOST_PORT',
  'BOT_INTERNAL_ADMIN_TOKEN',
  'BOT_INTERNAL_ADMIN_TOKEN_FILE',
  'SECRET_ENCRYPTION_KEY',
] as const satisfies readonly (keyof AppConfig)[];

const chatArchiveScopePolicySchema = z.object({
  noticeTemplate: chatArchiveNoticeTemplateSchema.optional(),
  includePrivateChats: z.boolean().optional(),
  includeBotMessages: z.boolean().optional(),
  includeCommands: z.boolean().optional(),
  communityMemberAccess: z.boolean().optional()
}).strict();

const optionalRetentionDaysSchema = z.preprocess((value) => (
  value === null || value === '' ? undefined : value
), z.number().int().positive().optional());

const chatArchivePolicySchema = z.object({
  noticeTemplate: chatArchiveNoticeTemplateSchema.optional(),
  archiveAllManagedGroups: z.boolean().optional(),
  archivePrivateChats: z.boolean().optional(),
  communityMemberAccess: z.boolean().optional(),
  scopeIds: z.array(z.string().trim().min(1)).optional(),
  scopePolicies: z.record(z.string().trim().min(1), chatArchiveScopePolicySchema).optional(),
  retentionDays: optionalRetentionDaysSchema
});

const chatArchivePolicyInputSchema = chatArchivePolicySchema.strict();

// 12-08: only what keeps a value meaningful is checked here; how far each may go is the account's traffic limits
// (`transport.trafficLimits`), which every policy read clamps into.
function structuralPolicySchema<K extends string>(bounds: Record<K, { min: number; max: number }>) {
  return z.object(Object.fromEntries((Object.entries(bounds) as Array<[K, { min: number; max: number }]>)
    .map(([key, range]) => [key, z.number().int().min(range.min).max(range.max).optional()])) as Record<K, z.ZodOptional<z.ZodNumber>>).strict();
}

const groupControlGovernorPolicySchema = structuralPolicySchema(STRUCTURAL_TRAFFIC_LIMITS.groupControlGovernor);

const privateMessageSafetyPolicySchema = structuralPolicySchema(STRUCTURAL_TRAFFIC_LIMITS.privateMessageSafety);

/**
 * Missing values take the conservative defaults. The pace keys (user 12-09) missing from a policy saved before them take
 * the values of the preset it was saved from, so an account on Cautious stays on Cautious; a policy that had stopped
 * first contacts (0 a day) keeps new people stopped. The hourly and daily budgets it may still hold are dropped. 12-08:
 * every value is then moved into the account's traffic limits (the defaults unless given).
 */
export function privateMessageSafetyPolicyFromSetting(value: unknown, limits: TrafficLimits = DEFAULT_TRAFFIC_LIMITS): PrivateMessageSafetyPolicy {
  const saved = isRecord(value) ? value : {};
  const configured = isRecord(value) ? privateMessageSafetyPolicySchema.parse(withoutKeys(value, RETIRED_PRIVATE_MESSAGE_SAFETY_POLICY_KEYS)) : {};
  const preset = PRIVATE_MESSAGE_SAFETY_PRESET_POLICIES[presetForPrivatePolicy(saved)];
  const policy = { ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY,
    ...Object.fromEntries(HUMAN_PACE_PRIVATE_KEYS.map((key) => [key, preset[key]])) } as PrivateMessageSafetyPolicy;
  if (saved.firstContactsPerDay === 0) policy.newPersonBurst = 0;
  for (const [key, entry] of Object.entries(configured) as Array<[keyof PrivateMessageSafetyPolicy, number | undefined]>) {
    if (entry !== undefined) policy[key] = entry;
  }
  const clamped = clampToTrafficLimits(validatePrivateMessageSafetyPolicy(policy), limits.privateMessageSafety);
  // Limits never make the policy contradict itself: the longest pause is at least the first.
  clamped.maxThrottlePauseMs = Math.max(clamped.maxThrottlePauseMs, clamped.throttlePauseMs);
  return validatePrivateMessageSafetyPolicy(clamped);
}

const readReceiptPolicySchema = z.object({
  groups: z.enum(['none', 'scoped', 'all']).optional(),
  privateChats: z.enum(['none', 'scoped-members', 'all']).optional()
}).strict();

const DEFAULT_RUNTIME_CONFIG_HOT_CACHE_TTL_MS = 5_000;

export function groupControlGovernorPolicyFromSetting(value: unknown, limits: TrafficLimits = DEFAULT_TRAFFIC_LIMITS): GroupControlGovernorPolicy {
  const configured = isRecord(value)
    ? groupControlGovernorPolicySchema.parse(withoutKeys(value, RETIRED_GROUP_CONTROL_POLICY_KEYS))
    : {};
  const saved = validateGroupControlGovernorPolicy({
    mutationSpacingMs: configured.mutationSpacingMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs,
    readSpacingMs: configured.readSpacingMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.readSpacingMs,
    spacingJitterMs: configured.spacingJitterMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.spacingJitterMs,
    baseCooldownMs: configured.baseCooldownMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.baseCooldownMs,
    maxCooldownMs: configured.maxCooldownMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.maxCooldownMs,
    cooldownJitterMs: configured.cooldownJitterMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.cooldownJitterMs,
    strikeResetAfterMs: configured.strikeResetAfterMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.strikeResetAfterMs,
    maxEligibilityWaitMs: configured.maxEligibilityWaitMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.maxEligibilityWaitMs,
    ...groupControlPaceFor(configured)
  });
  // 12-08: moved into the account's traffic limits; the longest cooldown stays at least the first.
  const clamped = clampToTrafficLimits(saved, limits.groupControlGovernor);
  clamped.maxCooldownMs = Math.max(clamped.maxCooldownMs, clamped.baseCooldownMs);
  return validateGroupControlGovernorPolicy(clamped);
}

/**
 * The pace (user 12-09: rates instead of hourly and daily budgets). A policy saved before it keeps its preset's pace:
 * Cautious doubles the spacing, Extra cautious quadruples it, so the saved change spacing tells which; their intervals
 * grow and their bursts shrink by the same factor.
 */
function groupControlPaceFor(configured: Partial<Record<keyof GroupControlGovernorPolicy, number | undefined>>):
  Pick<GroupControlGovernorPolicy, (typeof GROUP_CONTROL_PACE_KEYS)[number]> {
  const spacing = configured.mutationSpacingMs ?? DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs;
  const factor = spacing >= 4 * DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs ? 4
    : spacing >= 2 * DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY.mutationSpacingMs ? 2 : 1;
  const bursts = GROUP_CONTROL_BUDGET_KEYS as readonly string[];
  return Object.fromEntries(GROUP_CONTROL_PACE_KEYS.map((key) => {
    const standard = DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY[key];
    return [key, configured[key] ?? (bursts.includes(key) ? Math.max(1, Math.round(standard / factor)) : standard * factor)];
  })) as Pick<GroupControlGovernorPolicy, (typeof GROUP_CONTROL_PACE_KEYS)[number]>;
}

/** A saved setting without keys that were retired; the rest is still checked strictly. */
function withoutKeys(value: Record<string, unknown>, keys: readonly string[]): Record<string, unknown> {
  return Object.fromEntries(Object.entries(value).filter(([key]) => !keys.includes(key)));
}

export function readReceiptPolicyFromSetting(value: unknown): ReadReceiptPolicy {
  const configured = isRecord(value)
    ? readReceiptPolicySchema.parse(value)
    : {};
  return {
    groups: configured.groups ?? DEFAULT_READ_RECEIPT_POLICY.groups,
    privateChats: configured.privateChats ?? DEFAULT_READ_RECEIPT_POLICY.privateChats
  };
}

/** Validates aggregate invariants for settings edited as individual controls. */
export function validateRuntimeSettingValue(key: string, value: unknown): void {
  if (key === 'chatArchive.notice') z.object({ archiveUrl: chatArchiveNoticeUrlSchema }).strict().parse(value);
  if (key === CHAT_ARCHIVE_POLICY_SETTING_KEY) chatArchivePolicyInputSchema.parse(value);
  // The policies are checked as saved (no clamping); the console checks each value against the account's limits.
  if (key === GROUP_CONTROL_GOVERNOR_SETTING_KEY) {
    groupControlGovernorPolicyFromSetting(value, STRUCTURAL_TRAFFIC_LIMITS);
  }
  if (key === PRIVATE_MESSAGE_SAFETY_SETTING_KEY) {
    privateMessageSafetyPolicyFromSetting(value, STRUCTURAL_TRAFFIC_LIMITS);
  }
  if (key === TRAFFIC_LIMITS_SETTING_KEY) validateTrafficLimitsSetting(value);
  if (key === READ_RECEIPT_POLICY_SETTING_KEY) {
    readReceiptPolicyFromSetting(value);
  }
  if (key === NATIVE_CONTROL_POLICY_SETTING_KEY) nativeControlPolicyFromSetting(value);
}

export interface RuntimeConfigServiceOptions {
  hotCacheTtlMs?: number | undefined;
  now?: (() => number) | undefined;
}

export async function loadConfigWithDbOverrides(
  env: NodeJS.ProcessEnv = process.env,
  db: PrismaClient = prisma
): Promise<AppConfig> {
  const loaded = loadRuntimeEnv(env);
  const base = parseAppConfigEnv(loaded.env);
  const configInput: Record<string, unknown> = { ...base };

  try {
    const instanceConfig = await db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId: base.RUNTIME_BINDING_ID }
    });
    if (instanceConfig && isRecord(instanceConfig.configJson)) {
      const stored = withCurrentSettingNames(instanceConfig.configJson);
      for (const key of RUNTIME_BINDING_BOOTSTRAP_KEYS) {
        const value = stored[key];
        if (value !== undefined) {
          configInput[key] = value;
        }
      }
    }

    const runtimeConfig = new RuntimeConfigService(db, base.WHATSAPP_ACCOUNT_ID, base.RUNTIME_BINDING_ID);
    const chatArchivePolicy = await runtimeConfig.chatArchivePolicy(base);
    configInput.CHAT_ARCHIVE_RETENTION_DAYS = chatArchivePolicy.retentionDays ?? base.CHAT_ARCHIVE_RETENTION_DAYS;
  } catch (error) {
    if (!isMissingConfigTableError(error)) {
      throw error;
    }
  }

  return parseAppConfigInput(configInput);
}

export class RuntimeConfigService {
  private chatArchivePolicyCache: { value: ChatArchivePolicy; expiresAtMs: number } | undefined;
  private chatArchivePolicyLoad: Promise<ChatArchivePolicy> | undefined;
  private groupControlGovernorPolicyCache: {
    value: GroupControlGovernorPolicy;
    expiresAtMs: number;
  } | undefined;
  private groupControlGovernorPolicyLoad: Promise<GroupControlGovernorPolicy> | undefined;
  private privateMessageSafetyPolicyCache: { value: PrivateMessageSafetyPolicy; expiresAtMs: number } | undefined;
  private privateMessageSafetyPolicyLoad: Promise<PrivateMessageSafetyPolicy> | undefined;
  private readReceiptPolicyCache: { value: ReadReceiptPolicy; expiresAtMs: number } | undefined;
  private readReceiptPolicyLoad: Promise<ReadReceiptPolicy> | undefined;
  private nativeControlPolicyCache: { value: Promise<NativeControlPolicy>; expiresAtMs: number } | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId?: string | undefined,
    private readonly runtimeBindingId?: string | undefined,
    private readonly options: RuntimeConfigServiceOptions = {}
  ) {}

  async chatArchiveNoticeSettings(): Promise<{ archiveUrl: string; template: string; scopeTemplates: Record<string, string> }> {
    const [notice, policySetting] = await Promise.all([this.findSetting('chatArchive.notice'), this.findSetting(CHAT_ARCHIVE_POLICY_SETTING_KEY)]);
    const policy = chatArchivePolicySchema.parse(policySetting?.valueJson ?? {});
    const settings = z.object({ archiveUrl: chatArchiveNoticeUrlSchema.default('') }).parse(notice?.valueJson ?? {});
    return { archiveUrl: settings.archiveUrl, template: policy.noticeTemplate ?? '',
      scopeTemplates: Object.fromEntries(Object.entries(policy.scopePolicies ?? {}).map(([id, value]) => [id, value.noticeTemplate ?? ''])) };
  }

  async chatArchivePolicy(fallback: Pick<
    AppConfig,
    | 'CHAT_ARCHIVE_RETENTION_DAYS'
  >): Promise<ChatArchivePolicy> {
    const setting = await this.findSetting(CHAT_ARCHIVE_POLICY_SETTING_KEY);
    if (setting && isRecord(setting.valueJson)) {
      return normalizeChatArchivePolicy(chatArchivePolicySchema.parse(setting.valueJson));
    }
    return normalizeChatArchivePolicy({
      archiveAllManagedGroups: true,
      archivePrivateChats: true,
      communityMemberAccess: true,
      scopeIds: [],
      scopePolicies: {},
      retentionDays: fallback.CHAT_ARCHIVE_RETENTION_DAYS
    });
  }

  async cachedChatArchivePolicy(fallback: Pick<
    AppConfig,
    | 'CHAT_ARCHIVE_RETENTION_DAYS'
  >): Promise<ChatArchivePolicy> {
    const ttlMs = this.hotCacheTtlMs();
    if (ttlMs <= 0) {
      return this.chatArchivePolicy(fallback);
    }
    const now = this.now();
    if (this.chatArchivePolicyCache && this.chatArchivePolicyCache.expiresAtMs > now) {
      return this.chatArchivePolicyCache.value;
    }
    if (this.chatArchivePolicyLoad) {
      return this.chatArchivePolicyLoad;
    }
    const load = this.chatArchivePolicy(fallback)
      .then((policy) => {
        this.chatArchivePolicyCache = {
          value: policy,
          expiresAtMs: this.now() + ttlMs
        };
        return policy;
      })
      .finally(() => {
        if (this.chatArchivePolicyLoad === load) {
          this.chatArchivePolicyLoad = undefined;
        }
      });
    this.chatArchivePolicyLoad = load;
    return load;
  }

  clearChatArchivePolicyCache(): void {
    this.chatArchivePolicyCache = undefined;
    this.chatArchivePolicyLoad = undefined;
  }

  async reloadChatArchivePolicy(fallback: Pick<
    AppConfig,
    | 'CHAT_ARCHIVE_RETENTION_DAYS'
  >): Promise<ChatArchivePolicy> {
    this.clearChatArchivePolicyCache();
    return this.cachedChatArchivePolicy(fallback);
  }

  async setChatArchivePolicy(policy: ChatArchivePolicy): Promise<ChatArchivePolicy> {
    const parsed = normalizeChatArchivePolicy(chatArchivePolicyInputSchema.parse(policy));
    await this.upsertSetting({
      key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
      valueJson: parsed,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live chat archive policy for this account.'
    });
    if (this.hotCacheTtlMs() > 0) {
      this.chatArchivePolicyCache = {
        value: parsed,
        expiresAtMs: this.now() + this.hotCacheTtlMs()
      };
      this.chatArchivePolicyLoad = undefined;
    }
    return parsed;
  }

  async privateMessageSafetyPolicy(): Promise<PrivateMessageSafetyPolicy> {
    const [setting, limits] = await Promise.all([this.findSetting(PRIVATE_MESSAGE_SAFETY_SETTING_KEY), this.trafficLimits()]);
    return privateMessageSafetyPolicyFromSetting(setting?.valueJson, limits);
  }

  /** 12-08: this account's traffic limits (or the platform's), the defaults where none are set or one is unusable. */
  async trafficLimits(): Promise<TrafficLimits> {
    const setting = await this.findSetting(TRAFFIC_LIMITS_SETTING_KEY);
    return trafficLimitsFromSetting(setting?.valueJson);
  }

  /** Cached like the group-control policy; an unreadable setting keeps the conservative defaults. */
  async cachedPrivateMessageSafetyPolicy(): Promise<PrivateMessageSafetyPolicy> {
    const ttlMs = this.hotCacheTtlMs();
    const now = this.now();
    if (ttlMs > 0 && this.privateMessageSafetyPolicyCache && this.privateMessageSafetyPolicyCache.expiresAtMs > now) {
      return this.privateMessageSafetyPolicyCache.value;
    }
    if (this.privateMessageSafetyPolicyLoad) return this.privateMessageSafetyPolicyLoad;
    const load = this.privateMessageSafetyPolicy()
      .catch(() => ({ ...DEFAULT_PRIVATE_MESSAGE_SAFETY_POLICY }))
      .then((policy) => {
        this.privateMessageSafetyPolicyCache = { value: policy, expiresAtMs: this.now() + Math.max(ttlMs, 0) };
        return policy;
      })
      .finally(() => {
        if (this.privateMessageSafetyPolicyLoad === load) this.privateMessageSafetyPolicyLoad = undefined;
      });
    this.privateMessageSafetyPolicyLoad = load;
    return load;
  }

  async groupControlGovernorPolicy(): Promise<GroupControlGovernorPolicy> {
    const [setting, limits] = await Promise.all([this.findSetting(GROUP_CONTROL_GOVERNOR_SETTING_KEY), this.trafficLimits()]);
    return groupControlGovernorPolicyFromSetting(setting?.valueJson, limits);
  }

  async cachedGroupControlGovernorPolicy(): Promise<GroupControlGovernorPolicy> {
    const ttlMs = this.hotCacheTtlMs();
    if (ttlMs <= 0) {
      return this.groupControlGovernorPolicy();
    }
    const now = this.now();
    if (this.groupControlGovernorPolicyCache?.expiresAtMs &&
      this.groupControlGovernorPolicyCache.expiresAtMs > now) {
      return this.groupControlGovernorPolicyCache.value;
    }
    if (this.groupControlGovernorPolicyLoad) {
      return this.groupControlGovernorPolicyLoad;
    }
    const load = this.groupControlGovernorPolicy()
      .then((policy) => {
        this.groupControlGovernorPolicyCache = {
          value: policy,
          expiresAtMs: this.now() + ttlMs
        };
        return policy;
      })
      .finally(() => {
        if (this.groupControlGovernorPolicyLoad === load) {
          this.groupControlGovernorPolicyLoad = undefined;
        }
      });
    this.groupControlGovernorPolicyLoad = load;
    return load;
  }

  async readReceiptPolicy(): Promise<ReadReceiptPolicy> {
    const setting = await this.findSetting(READ_RECEIPT_POLICY_SETTING_KEY);
    return readReceiptPolicyFromSetting(setting?.valueJson);
  }

  async cachedReadReceiptPolicy(): Promise<ReadReceiptPolicy> {
    const ttlMs = this.hotCacheTtlMs();
    if (ttlMs <= 0) {
      return this.readReceiptPolicy();
    }
    const now = this.now();
    if (this.readReceiptPolicyCache && this.readReceiptPolicyCache.expiresAtMs > now) {
      return this.readReceiptPolicyCache.value;
    }
    if (this.readReceiptPolicyLoad) {
      return this.readReceiptPolicyLoad;
    }
    const load = this.readReceiptPolicy()
      .then((policy) => {
        this.readReceiptPolicyCache = {
          value: policy,
          expiresAtMs: this.now() + ttlMs
        };
        return policy;
      })
      .finally(() => {
        if (this.readReceiptPolicyLoad === load) {
          this.readReceiptPolicyLoad = undefined;
        }
      });
    this.readReceiptPolicyLoad = load;
    return load;
  }

  async nativeControlPolicy(): Promise<NativeControlPolicy> {
    const setting = await this.findSetting(NATIVE_CONTROL_POLICY_SETTING_KEY);
    return nativeControlPolicyFromSetting(setting?.valueJson);
  }

  /** Read for every native flow prompt, so it is cached for the hot-cache period; a failed read is not cached. */
  async cachedNativeControlPolicy(): Promise<NativeControlPolicy> {
    const ttlMs = this.hotCacheTtlMs();
    const now = this.now();
    if (ttlMs > 0 && this.nativeControlPolicyCache && this.nativeControlPolicyCache.expiresAtMs > now) {
      return this.nativeControlPolicyCache.value;
    }
    const value = this.nativeControlPolicy();
    if (ttlMs > 0) {
      const entry = { value, expiresAtMs: now + ttlMs };
      this.nativeControlPolicyCache = entry;
      value.catch(() => { if (this.nativeControlPolicyCache === entry) this.nativeControlPolicyCache = undefined; });
    }
    return value;
  }

  clearReadReceiptPolicyCache(): void {
    this.readReceiptPolicyCache = undefined;
    this.readReceiptPolicyLoad = undefined;
  }

  async reloadReadReceiptPolicy(): Promise<ReadReceiptPolicy> {
    this.clearReadReceiptPolicyCache();
    return this.cachedReadReceiptPolicy();
  }

  async setReadReceiptPolicy(policy: ReadReceiptPolicy): Promise<ReadReceiptPolicy> {
    const parsed = readReceiptPolicyFromSetting(readReceiptPolicySchema.parse(policy));
    await this.upsertSetting({
      key: READ_RECEIPT_POLICY_SETTING_KEY,
      valueJson: parsed,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      description: 'Live read receipt policy for this account.'
    });
    if (this.hotCacheTtlMs() > 0) {
      this.readReceiptPolicyCache = {
        value: parsed,
        expiresAtMs: this.now() + this.hotCacheTtlMs()
      };
      this.readReceiptPolicyLoad = undefined;
    }
    return parsed;
  }

  async primaryTransportProvider(
    fallback: AppConfig['WA_PRIMARY_TRANSPORT_PROVIDER']
  ): Promise<AppConfig['WA_PRIMARY_TRANSPORT_PROVIDER']> {
    if (!this.runtimeBindingId) {
      return fallback;
    }
    const row = await this.db.runtimeBindingConfig.findUnique({
      where: { runtimeBindingId: this.runtimeBindingId },
      select: { configJson: true }
    });
    const configured = isRecord(row?.configJson)
      ? row.configJson.WA_PRIMARY_TRANSPORT_PROVIDER
      : undefined;
    if (configured === undefined) {
      return fallback;
    }
    return appConfigSchema.shape.WA_PRIMARY_TRANSPORT_PROVIDER.parse(configured) as AppConfig['WA_PRIMARY_TRANSPORT_PROVIDER'];
  }

  async providerMethodPolicy(): Promise<TransportProviderMethodPolicy> {
    if (!this.whatsAppAccountId) {
      return {};
    }
    const rows = await this.db.whatsAppProviderMethodPolicy.findMany({
      where: { whatsAppAccountId: this.whatsAppAccountId },
      select: {
        providerId: true,
        methodName: true,
        enabled: true,
        preferenceOrder: true,
        fallbackOrder: true
      },
      orderBy: [
        { methodName: 'asc' },
        { preferenceOrder: 'asc' },
        { fallbackOrder: 'asc' },
        { providerId: 'asc' }
      ]
    });
    const disabled: Partial<Record<TransportProviderId, TransportMethodName[]>> = {};
    const preferences = new Map<TransportMethodName, Array<{ providerId: TransportProviderId; order: number }>>();
    for (const row of rows) {
      if (!TRANSPORT_METHOD_NAME_SET.has(row.methodName as TransportMethodName)) {
        continue;
      }
      const methodName = row.methodName as TransportMethodName;
      if (!transportMethodPolicyConfigurable(methodName)) {
        continue;
      }
      if (!row.enabled) {
        disabled[row.providerId] = [...(disabled[row.providerId] ?? []), methodName];
        continue;
      }
      const order = row.preferenceOrder ?? row.fallbackOrder;
      if (order === null || order === undefined) {
        continue;
      }
      preferences.set(methodName, [
        ...(preferences.get(methodName) ?? []),
        { providerId: row.providerId, order }
      ]);
    }
    return {
      disabled,
      preferences: Object.fromEntries(
        [...preferences.entries()].map(([methodName, entries]) => [
          methodName,
          entries
            .sort((left, right) => left.order - right.order || left.providerId.localeCompare(right.providerId))
            .map((entry) => entry.providerId)
        ])
      )
    };
  }

  async upsertSetting(input: {
    key: string;
    valueJson: unknown;
    restartRequirement: ConfigRestartRequirement;
    description?: string | undefined;
    importedFromEnvAt?: Date | undefined;
  }): Promise<void> {
    const valueJson = input.valueJson as Prisma.InputJsonValue;
    const optionalData = {
      ...(input.description !== undefined ? { description: input.description } : {}),
      ...(input.importedFromEnvAt !== undefined ? { importedFromEnvAt: input.importedFromEnvAt } : {})
    };
    if (!this.whatsAppAccountId) {
      const existing = await this.db.runtimeSetting.findFirst({
        where: { whatsAppAccountId: null, key: input.key },
        select: { id: true }
      });
      if (existing) {
        await this.db.runtimeSetting.update({
          where: { id: existing.id },
          data: {
            valueJson,
            restartRequirement: input.restartRequirement,
            ...optionalData
          }
        });
        return;
      }
      await this.db.runtimeSetting.create({
        data: {
          key: input.key,
          valueJson,
          restartRequirement: input.restartRequirement,
          ...optionalData
        }
      });
      return;
    }

    await this.db.runtimeSetting.upsert({
      where: {
        whatsAppAccountId_key: {
          whatsAppAccountId: this.whatsAppAccountId,
          key: input.key
        }
      },
      create: {
        whatsAppAccountId: this.whatsAppAccountId,
        key: input.key,
        valueJson,
        restartRequirement: input.restartRequirement,
        ...optionalData
      },
      update: {
        valueJson,
        restartRequirement: input.restartRequirement,
        ...optionalData
      }
    });
  }

  private async findSetting(key: string) {
    if (this.whatsAppAccountId) {
      const instanceSetting = await this.db.runtimeSetting.findUnique({
        where: {
          whatsAppAccountId_key: {
            whatsAppAccountId: this.whatsAppAccountId,
            key
          }
        }
      });
      if (instanceSetting) {
        return instanceSetting;
      }
    }
    return this.db.runtimeSetting.findFirst({
      where: { whatsAppAccountId: null, key },
      orderBy: { updatedAt: 'desc' }
    });
  }

  private hotCacheTtlMs(): number {
    return this.options.hotCacheTtlMs ?? DEFAULT_RUNTIME_CONFIG_HOT_CACHE_TTL_MS;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

export function runtimeBindingBootstrapConfigFromAppConfig(config: AppConfig): Record<string, unknown> {
    return Object.fromEntries(RUNTIME_BINDING_BOOTSTRAP_KEYS.map((key) => [key, config[key]]));
}

export function chatArchivePolicyFromAppConfig(config: AppConfig): ChatArchivePolicy {
  return {
    archiveAllManagedGroups: true,
    archivePrivateChats: true,
    communityMemberAccess: true,
    scopeIds: [],
    scopePolicies: {},
    retentionDays: config.CHAT_ARCHIVE_RETENTION_DAYS
  };
}

function normalizeChatArchivePolicy(policy: ChatArchivePolicy): ChatArchivePolicy {
  return {
    ...(policy.noticeTemplate !== undefined ? { noticeTemplate: policy.noticeTemplate } : {}),
    archiveAllManagedGroups: policy.archiveAllManagedGroups !== false,
    archivePrivateChats: policy.archivePrivateChats !== false,
    communityMemberAccess: policy.communityMemberAccess !== false,
    scopeIds: uniqueStrings(policy.scopeIds ?? []),
    scopePolicies: normalizeChatArchiveScopePolicies(policy.scopePolicies),
    ...(policy.retentionDays !== undefined ? { retentionDays: policy.retentionDays } : {})
  };
}

function normalizeChatArchiveScopePolicies(
  scopePolicies: ChatArchivePolicy['scopePolicies']
): NonNullable<ChatArchivePolicy['scopePolicies']> {
  const normalized: NonNullable<ChatArchivePolicy['scopePolicies']> = {};
  for (const [scopeId, policy] of Object.entries(scopePolicies ?? {})) {
    const normalizedScopeId = scopeId.trim();
    if (!normalizedScopeId) continue;
    normalized[normalizedScopeId] = {
      ...(policy.noticeTemplate !== undefined ? { noticeTemplate: policy.noticeTemplate } : {}),
      includePrivateChats: policy.includePrivateChats === true,
      includeBotMessages: policy.includeBotMessages === true,
      includeCommands: policy.includeCommands === true,
      communityMemberAccess: policy.communityMemberAccess === true
    };
  }
  return normalized;
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function isMissingConfigTableError(error: unknown): boolean {
  return error instanceof Error && (
    error.message.includes('RuntimeBindingConfig') ||
    error.message.includes('RuntimeSetting') ||
    error.message.includes('does not exist')
  );
}
