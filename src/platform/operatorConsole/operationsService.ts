import { validatePluginConfigurationMetadata } from '../../../packages/plugin-sdk/src/configuration';
import { scopeTimezoneSchema } from '../governance/scopes/scopeClock';
import type { Dirent } from 'node:fs';
import {
  readdir,
  stat
} from 'node:fs/promises';
import { randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import {
  ChatContext as PrismaChatContext,
  EnrollmentStatus,
  KnownAccessPlane,
  KnownAccessSourceKind,
  ManagementMode,
  OutboxStatus,
  PermissionEffect,
  Prisma,
  ScopeKind,
  type PrismaClient
} from '@prisma/client';
import { z } from 'zod';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';
import { prisma } from '../db/prisma';
import { CommandRouter } from '../../adminBot/router/commandRouter';
import { CommandGuard } from '../../adminBot/router/commandGuard';
import { registerHelpCommand } from '../../adminBot/router/help';
import { isCommandEligibleForNewcomerGuide, registeredCommandName } from '../../adminBot/router/scopeGuide';
import { registerOwnerCommands } from '../../adminBot/commands/ownerCommands';
import { FlowEngine } from '../../adminBot/flows/flowEngine';
import { OwnerManager } from '../governance/owners/ownerManager';
import { SubownerManager } from '../governance/subowners/subownerManager';
import { registerSubownerCommands } from '../../adminBot/commands/subownerCommands';
import { PermissionManager } from '../governance/permissions/permissionManager';
import { scopePermissionInventory } from '../governance/permissions/scopePermissionInventory';
import { registerPermissionCommands } from '../../adminBot/commands/permissionCommands';
import { AccountManager, type AccessPlaneFilter, type KnownTypeFilter } from '../governance/accounts/accountManager';
import { registerAccountCommands } from '../../adminBot/commands/accountCommands';
import { GroupManager } from '../governance/groups/groupManager';
import { registerGroupCommands } from '../../adminBot/commands/groupCommands';
import { ScopeManager, ScopeRenameGlobalScopeError } from '../governance/scopes/scopeManager';
import {
  ScopeDuplicationGlobalSourceError,
  ScopeDuplicationRateLimitError,
  ScopeDuplicationService,
  ScopeDuplicationSourceNotFoundError
} from '../governance/scopes/scopeDuplicationService';
import { registerScopeCommands } from '../../adminBot/commands/scopeCommands';
import { AuditService, registerAuditCommands } from '../audit';
import { OpsService, registerOpsCommands } from '../operations';
import { OutboxService } from '../outbox/outboxService';
import {
  createOutboxDeliveryQueue,
  createOutboxWakeCallback
} from '../outbox/outboxDeliveryQueue';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import { registerPluginCommands } from '../../adminBot/commands/pluginCommands';
import { registerChatArchiveCommands } from '../../adminBot/commands/chatArchiveCommands';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { BUNDLED_PLUGINS, BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import type { BotPlugin, PluginCommandContext } from '../pluginRuntime/types';
import { OFFICIAL_PLUGINS } from '../../plugins/official';
import {
  CORE_EN_MESSAGES,
  CORE_MESSAGE_NAMESPACE,
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  I18nService,
  OpenAiTranslationProvider,
  generateLanguagePack,
  normalizeLocale,
  readLanguagePackDirectory,
  registerLanguageCommands
} from '../i18n';
import type {
  GenerateLanguagePackTranslationOptions,
  LanguagePackGenerationResult,
  LanguagePackPlaceholderMode,
  LanguagePackScope,
  LocalePreferenceSubjectKind,
  MessageCatalog,
  ObsoleteKeyStrategy
} from '../i18n';
import { BotSettingsService, OPENAI_API_KEY_SETTING_KEY } from '../settings';
import {
  ChatArchiveAccessService,
  ChatArchiveExportService,
  ChatArchiveService,
  LocalChatArchiveMediaStore,
  isSafeInlineArchiveMediaMimeType,
  isChatArchiveExportTooLargeError,
  normalizedArchiveMediaMimeType,
  type ChatArchiveExportCoverage,
  type ChatArchivePolicy,
  type ChatArchiveExportFormat
} from '../chatArchive';
import { loadConfig, type AppConfig } from '../config/runtimeConfig';
import { RuntimeConfigService } from '../config/configModel';
import { IdentityAddressService } from '../identity/identityAddressService';
import type {
  BotRuntimeConnectionStatus,
  OperatorConsoleCommandSummary,
  OperatorConsoleCommandSurfaceStatus,
  OperatorConsoleDatabaseStatus
} from './types';
import {
  fetchRuntimeBridgeStatus,
  RuntimeBridgeClientError,
  RuntimeBridgeTimeoutError,
  runtimeBridgeErrorMessage
} from './runtimeBridgeClient';
import { PrismaAuditLogger } from '../audit/auditLog';
import { logger } from '../logging/logger';
import { PluginStoreService } from './pluginStoreService';
import { OPERATOR_CONSOLE_ACTIONS, operatorConsoleActionsByCommand } from './actionDefinitions';
import { validatePluginManifest } from '../pluginRuntime/manifest';
import type { TransportAdapter } from '../transport/transportTypes';
import { OperatorConsoleProviderMethodService } from './providerMethodService';
import { operatorConsoleActorWid } from './auth';
import { WABP_CONSOLE_CANONICAL_ORIGIN } from './config';
import {
  NATIVE_CONTROL_CATALOG,
  nativeControlById,
  parseNativeControlValue
} from '../whatsappControls/nativeControls';
import { createPluginDatabaseRegistry } from '../pluginRuntime/runtime/pluginDatabase';
import { EVENTS_PLUGIN_ID, eventsDatabases } from '../../plugins/official/community-events/manifest';
import { eventProfileSchema, parseEventsConfig } from '../../plugins/official/community-events/config';
import {
  renameEventConditionalTextToken,
  renameEventTemplateToken
} from '../../plugins/official/community-events/template';
import {
  eventQuestionKeyRenameRecoveryDecision,
  eventQuestionKeyRenameAuthority,
  eventQuestionKeyRenameAuthorityRevision
} from '../../plugins/official/community-events/questionKeyRenameRecovery';
import { eventProfileQuestionSchemaRevision } from '../../plugins/official/community-events/profileRevision';
import { renderCurrentScopeCalendarDocument } from '../../plugins/official/community-events/calendarStatus';
import { calendarPublicationTarget, type CalendarPublicationOutcome } from '../../plugins/official/community-events/calendarPublication';
import { eventsCalendarSubscriptionUrl } from '../../plugins/official/community-events/calendarSubscription';
import { eventCalendarHintReplayResultSchema } from '../../plugins/official/community-events/operatorActions';
import { eventAttendanceVotesFromSnapshot } from '../../plugins/official/community-events/attendanceLifecycle';
import { scopeCalendarPath } from '../../plugins/official/community-events/ics';
import {
  assertScopeEventCalendarOwnershipResolved,
  assignUnassignedEventCalendarOwnership,
  beginEventQuestionKeyRename,
  EventQuestionKeyRenameConflictError,
  eventsDatabase,
  getEvent,
  getCalendarPublicationStatus,
  listCalendarEvents,
  listUnassignedEventCalendarOwnership,
  listPendingEventQuestionKeyRenames,
  listScopeEvents,
  listEventAnnouncementMessages,
  listVotes,
  resolvedEventCalendarId,
  renewEventQuestionKeyRenameLease,
  settleEventQuestionKeyRename,
  updateEventCalendarStatus,
  type StoredCalendarPublicationStatus,
  type StoredEventRecord,
  type StoredEventVote
} from '../../plugins/official/community-events/store';
import {
  SEND_GROUP_HISTORY_EXPORT_FORMATS,
  parseSendGroupHistoryConfig
} from '../../plugins/official/send-group-history/config';
import { normalizeSendGroupHistoryDocumentSet } from '../../plugins/official/send-group-history/delivery';
import { sendableGroupHistoryMessageCount } from '../../plugins/official/send-group-history/systemMessages';
import { migrateOfficialPluginIds } from '../pluginRuntime/manager/officialPluginIdMigration';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../transport/transportFileLoader';
import {
  NativeControlOperationRunner,
  type NativeControlOperationInput,
  type NativeControlOperationService,
  type NativeControlOperationSnapshot
} from './nativeControlOperationRunner';

const REQUIRED_OPERATOR_CONSOLE_TABLES = [
  'GroupRegistry',
  'PluginInstance',
  'PluginInstallation',
  'PluginRegistrySource',
  'OutboxMessage',
  'JobRecord',
  'AuditLog',
  'BotSetting',
  'LanguagePackInstallation',
  'WaMessageSearchDocument',
  'WaMessageMedia'
] as const;

const SEND_GROUP_HISTORY_PLUGIN_ID = 'official.send-group-history';
const SEND_GROUP_HISTORY_DAY_MS = 24 * 60 * 60 * 1000;
const EVENT_QUESTION_KEY_RENAME_LEASE_MS = 5 * 60 * 1000;

const optionalRuntimeBindingIdSchema = z.preprocess(firstQueryValue, z.string().trim().min(1).optional())
  .transform((value) => value || undefined);
const requiredRuntimeBindingIdSchema = z.preprocess(firstQueryValue, z.string().trim().min(1));
const optionalBooleanQueryParam = z.preprocess(booleanQueryValue, z.boolean().optional());

const actionEnvelopeSchema = z.object({
  confirm: z.boolean().optional(),
  envFile: z.string().trim().min(1).optional(),
  runtimeBindingId: optionalRuntimeBindingIdSchema
}).passthrough();

const selectedRuntimeSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema
});

const groupChatIdSchema = z.string()
  .trim()
  .regex(/^[^\s@]+@g\.us$/i)
  .transform((value) => value.toLowerCase());

const languageScopeSchema = z.object({
  kind: z.enum(['GLOBAL', 'SCOPE', 'GROUP', 'IDENTITY']),
  subjectId: z.string().min(1)
});

const languagePlaceholderModeSchema = z.enum(['empty', 'source', 'todo']);
const languageObsoleteKeyStrategySchema = z.enum(['keep', 'prune', 'file']);

const optionalScopeIdSchema = z.object({
  scopeId: z.string().min(1).optional()
});

const optionalArchiveQueryParam = z.preprocess(
  firstQueryValue,
  z.string().trim().optional()
).transform((value) => value || undefined);
const requiredArchiveQueryParam = z.preprocess(firstQueryValue, z.string().trim().min(1));
const optionalArchiveLimitParam = z.preprocess((value) => {
  const first = firstQueryValue(value);
  return first === '' ? undefined : first;
}, z.coerce.number().int().positive().optional());

const chatArchiveBrowseInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  query: optionalArchiveQueryParam,
  chatId: optionalArchiveQueryParam,
  authorWid: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  limit: optionalArchiveLimitParam
}).strict();
const chatArchiveMessagesInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: optionalArchiveQueryParam,
  query: optionalArchiveQueryParam,
  authorWid: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  pageSize: z.preprocess((value) => {
    const first = firstQueryValue(value);
    return first === '' ? undefined : first;
  }, z.coerce.number().int().min(1).max(100).optional()),
  cursor: optionalArchiveQueryParam
}).strict().refine(
  (input) => Boolean(input.chatId || input.query),
  { message: 'Choose a conversation or enter a search query.' }
);
const chatArchiveMessageDetailInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam,
  searchDocumentId: requiredArchiveQueryParam
}).strict();
const chatArchiveDeleteInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam
}).strict();
const chatArchiveDeleteResultSchema = z.object({
  chatId: z.string().trim().min(1),
  deletedMessages: z.number().int().nonnegative(),
  deletedMedia: z.number().int().nonnegative(),
  deletedChat: z.boolean()
}).strict();
const chatArchiveExportInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam,
  format: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  maxMessages: z.preprocess((value) => {
    const first = firstQueryValue(value);
    return first === '' ? undefined : first;
  }, z.coerce.number().int().min(1).max(20_000).optional()),
  overflowStrategy: z.preprocess(
    firstQueryValue,
    z.enum(['reject', 'truncate_oldest', 'truncate_newest']).optional()
  ),
  disposition: z.preprocess(firstQueryValue, z.enum(['inline', 'attachment']).optional()).optional()
}).strict();
const chatArchiveMediaParamsSchema = z.object({
  mediaId: z.string().trim().min(1),
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  disposition: z.preprocess(firstQueryValue, z.enum(['inline', 'attachment']).optional()).optional()
}).strict();
const eventCalendarParamsSchema = z.object({
  scopeId: z.string().trim().min(1),
  calendarId: z.string().trim().min(1)
});
const eventCalendarRuntimeParamsSchema = eventCalendarParamsSchema.merge(selectedRuntimeSchema);
const eventCalendarFeedParamsSchema = eventCalendarParamsSchema.merge(selectedRuntimeSchema);
const eventProfileOptionsRuntimeParamsSchema = z.object({
  scopeId: z.string().trim().min(1)
}).merge(selectedRuntimeSchema);
const eventScopeRuntimeParamsSchema = eventProfileOptionsRuntimeParamsSchema;
const eventQuestionRenameInputSchema = eventScopeRuntimeParamsSchema.extend({
  profileId: z.string().trim().min(1),
  oldKey: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  newKey: z.string().trim().regex(/^[A-Za-z][A-Za-z0-9_-]*$/),
  expectedProfile: z.record(z.unknown()),
  confirm: z.literal(true)
}).strict();
const eventTerminateInputSchema = eventScopeRuntimeParamsSchema.extend({
  eventId: z.string().trim().min(1),
  confirm: z.literal(true),
  reason: z.string().trim().min(1).max(500).optional(),
  calendarDisposition: z.enum(['cancelled', 'hidden']).default('hidden'),
  deleteAnnouncementMessages: z.boolean().default(true)
}).strict();
const eventCalendarHintReplayOperatorInputSchema = eventScopeRuntimeParamsSchema.extend({
  eventId: z.string().trim().min(1)
}).strict();
const eventCalendarDispositionInputSchema = eventScopeRuntimeParamsSchema.extend({
  eventId: z.string().trim().min(1),
  calendarDisposition: z.enum(['cancelled', 'hidden']),
  reason: z.string().trim().min(1).max(500).optional()
}).strict();
const eventCalendarOwnershipInputSchema = eventScopeRuntimeParamsSchema.extend({
  eventId: z.string().trim().min(1),
  calendarId: z.string().trim().min(1).max(128).nullable(),
  confirm: z.literal(true)
}).strict();
const eventAdoptionRuntimeParamsSchema = eventProfileOptionsRuntimeParamsSchema.extend({
  profileId: z.preprocess(firstQueryValue, z.string().trim().min(1))
});
const eventCalendarSubscriptionQuerySchema = z.object({
  token: z.preprocess(firstQueryValue, z.string().trim().min(1))
}).strict();
const eventAdoptionInputSchema = selectedRuntimeSchema.extend({
  eventId: z.string().trim().min(1).optional(),
  scopeId: z.string().trim().min(1),
  mode: z.enum(['poll', 'group']),
  profileId: z.string().trim().min(1),
  answers: z.record(z.string()).default({}),
  locale: z.string().trim().min(1).optional(),
  pollWaMsgId: z.string().trim().min(1).optional(),
  subgroupChatId: groupChatIdSchema.optional()
}).strict();
const sendGroupHistoryScopeParamsSchema = z.object({
  scopeId: z.string().trim().min(1)
});
const sendGroupHistoryScopeContextSchema = sendGroupHistoryScopeParamsSchema.merge(selectedRuntimeSchema);
const sendGroupHistoryPreflightInputSchema = sendGroupHistoryScopeContextSchema.extend({
  chatId: groupChatIdSchema,
  formats: z.array(z.enum(SEND_GROUP_HISTORY_EXPORT_FORMATS)).min(1)
    .transform((formats) => [...new Set(formats)]),
  historyDays: z.number().int().positive().max(3650).nullable()
}).strict();

type ChatArchiveBrowseInput = z.infer<typeof chatArchiveBrowseInputSchema>;
type ChatArchiveMessagesInput = z.infer<typeof chatArchiveMessagesInputSchema>;
type ChatArchiveMessageDetailInput = z.infer<typeof chatArchiveMessageDetailInputSchema>;
type ChatArchiveDeleteInput = z.infer<typeof chatArchiveDeleteInputSchema>;
type ChatArchiveExportInput = z.infer<typeof chatArchiveExportInputSchema>;
type ChatArchiveMediaParams = z.infer<typeof chatArchiveMediaParamsSchema>;

interface OfficialEventsAdoptionOption {
  value: string;
  label: string;
  chatId?: string | undefined;
  timestamp?: string | undefined;
  eventId?: string | undefined;
}

interface OfficialEventsScopeEventSummary {
  id: string;
  title: string;
  profileId: string;
  profileLabel: string;
  origin: string;
  eventStatus: string;
  groupLifecycleStatus: string;
  calendarStatus: string;
  calendarId: string;
  calendarOwnershipStatus: string;
  actorLabel: string;
  actorWid: string;
  startsAt: string;
  startsAtUtc: string;
  endsAt: string;
  spanKind: string;
  timezone: string;
  localDate: string;
  localTime: string;
  place: string;
  answers: Record<string, string>;
  closeAt: string;
  cleanupAt: string;
  pollWaMsgId: string;
  pollQuestion: string;
  subgroupChatId: string;
  subgroupTitle: string;
  groupTitle: string;
  voteCount: number;
  attendanceCount: number;
  createdAt: string;
  updatedAt: string;
  closedAt: string;
  cleanedAt: string;
  cancelledAt: string;
  cancelledByLabel: string;
  cancelReason: string;
  error: string;
  cancellationArtifactCleanup: {
    pending: number;
    confirmed: number;
    unconfirmed: number;
    rejected: number;
    failed: number;
  };
}

const actionSchemas = {
  groupStatus: z.object({ chatId: groupChatIdSchema }),
  groupNewScope: z.object({ kind: z.nativeEnum(ScopeKind), name: z.string().trim().min(1) }),
  groupScopeLink: z.object({ scopeId: z.string().min(1), chatId: groupChatIdSchema }),
  groupMode: z.object({ chatId: groupChatIdSchema, mode: z.nativeEnum(ManagementMode) }),
  groupChat: z.object({ chatId: groupChatIdSchema }),
  subownerTargets: z.object({
    targetWids: z.array(z.string().trim().min(1)).min(1)
  }).transform((input) => ({
    targetWids: uniqueStrings(input.targetWids)
  })),
  subownerAudit: z.object({ limit: z.number().int().positive().optional() }),
  accountTarget: z.object({
    wid: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional(),
    groupId: z.string().trim().min(1).optional()
  }),
  accountList: z.object({
    mode: z.enum(['known-type', 'access-plane']).optional(),
    value: z.string().trim().min(1).optional(),
    scopeId: z.string().trim().min(1).optional()
  }),
  accountKnownType: z.object({
    wid: z.string().trim().min(1),
    knownType: z.enum(['bot_admin', 'bot_group', 'bot_contact'])
  }),
  accountAccessPlane: z.object({
    wid: z.string().trim().min(1),
    accessPlane: z.enum(['none', 'bot_admin', 'group_admin', 'group_member'])
  }),
  accountScopedRole: z.object({
    wid: z.string().trim().min(1),
    scopeId: z.string().trim().min(1),
    roleName: z.string().trim().optional()
  }),
  permissionRole: z.object({
    targetWid: z.string().trim().min(1),
    roleName: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional()
  }),
  permissionOverride: z.object({
    targetWid: z.string().trim().min(1),
    action: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional(),
    reason: z.string().trim().min(1).optional()
  }),
  permissionAllowReconcile: z.object({
    action: z.string().trim().min(1),
    previousAction: z.string().trim().min(1).optional(),
    scopeId: z.string().trim().min(1),
    identityIds: z.array(z.string().trim().min(1)).max(10_000),
    reason: z.string().trim().min(1).optional()
  }).transform((input) => ({
    ...input,
    identityIds: uniqueStrings(input.identityIds).sort(),
    previousAction: input.previousAction === input.action ? undefined : input.previousAction
  })),
  permissionEffective: z.object({
    targetWid: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional()
  }),
  permissionWhoCan: z.object({
    action: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional()
  }),
  permissionWhy: z.object({
    actorWid: z.string().trim().min(1),
    action: z.string().trim().min(1),
    scopeId: z.string().trim().min(1).optional(),
    targetWid: z.string().trim().min(1).optional()
  }),
  auditRecent: z.object({
    action: z.string().trim().min(1).optional(),
    limit: z.number().int().positive().optional()
  }),
  auditSearch: z.object({
    action: z.string().trim().min(1),
    actorWid: z.string().trim().min(1).optional(),
    target: z.string().trim().min(1).optional(),
    since: z.string().datetime().optional(),
    until: z.string().datetime().optional(),
    limit: z.number().int().positive().optional()
  }),
  auditShow: z.object({ id: z.string().trim().min(1) }),
  outboxList: z.object({
    status: z.nativeEnum(OutboxStatus).optional(),
    limit: z.number().int().positive().optional()
  }),
  outboxShow: z.object({ id: z.string().trim().min(1) }),
  languageSource: z.object({ sourcePath: z.string().trim().min(1) }),
  languageInstall: z.object({
    sourcePath: z.string().trim().min(1),
    scope: languageScopeSchema.optional()
  }),
  languageLocaleScope: z.object({
    locale: z.string().trim().min(1),
    scope: languageScopeSchema.optional()
  }),
  languageSet: z.object({
    subjectKind: z.enum(['GLOBAL', 'SCOPE', 'GROUP', 'IDENTITY']),
    subjectId: z.string().trim().min(1),
    locale: z.string().trim().min(1)
  }),
  languageReload: z.object({ locale: z.string().trim().min(1).optional() }),
  languageGenerate: z.object({
    locale: z.string().trim().min(1),
    outDir: z.string().trim().min(1).optional(),
    packId: z.string().trim().min(1).optional(),
    version: z.string().trim().min(1).optional(),
    displayName: z.string().trim().min(1).optional(),
    fallbackLocale: z.string().trim().min(1).optional(),
    placeholderMode: languagePlaceholderModeSchema.optional(),
    obsoleteKeyStrategy: languageObsoleteKeyStrategySchema.optional(),
    check: z.boolean().optional(),
    install: z.boolean().optional(),
    scope: languageScopeSchema.optional(),
    translate: z.boolean().optional(),
    provider: z.enum(['openai']).optional(),
    translationModel: z.string().trim().min(1).optional(),
    apiKeySetting: z.string().trim().min(1).optional(),
    sourceLocale: z.string().trim().min(1).optional(),
    translateExisting: z.boolean().optional(),
    translateStale: z.boolean().optional(),
    translationBatchSize: z.number().int().positive().optional()
  }),
  pluginId: z.object({ pluginId: z.string().trim().min(1) }),
  pluginVersion: z.object({
    pluginId: z.string().trim().min(1),
    version: z.string().trim().min(1).optional()
  }),
  pluginRemove: z.object({
    pluginId: z.string().trim().min(1),
    force: z.boolean().optional(),
    purgeData: z.boolean().optional()
  }),
  pluginRemovalAbandon: z.object({
    pluginId: z.string().trim().min(1),
    consumerKey: z.string().trim().min(1),
    processInstanceId: z.string().trim().min(1)
  }),
  pluginSource: z.object({
    sourceKind: z.string().trim().min(1),
    sourceUri: z.string().trim().min(1),
    trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE']).optional()
  }),
  pluginScope: z.object({
    pluginId: z.string().trim().min(1),
    scopeId: z.string().trim().min(1)
  }),
  pluginConfig: z.object({
    pluginId: z.string().trim().min(1),
    scopeId: z.string().trim().min(1),
    config: z.unknown().default({})
  }),
  pluginConfigUnset: z.object({
    pluginId: z.string().trim().min(1),
    scopeId: z.string().trim().min(1),
    key: z.string().trim().min(1)
  }),
  pluginTrust: z.object({
    pluginId: z.string().trim().min(1),
    trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE'])
  }),
  pluginReload: z.object({ pluginId: z.string().trim().min(1).optional() }),
  scopeDelete: z.object({
    scopeId: z.string().trim().min(1),
    confirm: z.boolean().optional()
  }),
  scopeTimezone: z.object({
    scopeId: z.string().trim().min(1),
    timezone: scopeTimezoneSchema.nullable(),
    runtimeBindingId: z.string().trim().min(1).optional()
  }).strict(),
  scopeRename: z.object({
    scopeId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    runtimeBindingId: z.string().trim().min(1).optional()
  }).strict(),
  scopeDuplicate: z.object({
    sourceScopeId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    copyPlugins: z.boolean(),
    copyLanguage: z.boolean(),
    copyArchivePolicy: z.boolean(),
    copyGroups: z.boolean(),
    copyAccess: z.boolean(),
    copyIdentityPluginConfig: z.boolean(),
    confirm: z.boolean(),
    runtimeBindingId: z.string().trim().min(1).optional()
  }).strict()
};

const groupTreeInputSchema = z.object({
  runtimeBindingId: z.string().trim().min(1).optional(),
  filter: z.string().trim().min(1).optional(),
  includeInactive: optionalBooleanQueryParam
}).strict();

const groupRuntimeInputSchema = z.object({
  runtimeBindingId: z.string().trim().min(1)
}).strict();

const groupManagementTargetSchema = z.object({
  chatId: groupChatIdSchema,
  runtimeBindingId: z.string().trim().min(1)
}).strict();

const groupEnrollmentMutationSchema = groupManagementTargetSchema.extend({
  action: z.enum(['enroll', 'unenroll', 'ignore', 'unignore', 'restore', 'markLeft']),
  displayName: z.string().trim().min(1).optional()
}).strict();

const groupModeMutationSchema = groupManagementTargetSchema.extend({
  mode: z.nativeEnum(ManagementMode)
}).strict();

const groupScopeMutationSchema = groupManagementTargetSchema.extend({
  scopeId: z.string().trim().min(1),
  displayName: z.string().trim().min(1).optional()
}).strict();

const groupCreateInputSchema = groupRuntimeInputSchema.extend({
  title: z.string().trim().min(1),
  participantWids: z.array(z.string().trim().min(1)).default([]),
  scopeId: z.string().trim().min(1).optional(),
  autoSendInviteV4: z.boolean().optional()
}).strict();

const communityCreateInputSchema = groupRuntimeInputSchema.extend({
  title: z.string().trim().min(1),
  description: z.string().trim().optional()
}).strict();

const groupSettingsInputSchema = groupRuntimeInputSchema.extend({
  subject: z.string().trim().min(1).optional(),
  description: z.string().optional(),
  messagesAdminsOnly: z.boolean().optional(),
  infoAdminsOnly: z.boolean().optional()
}).strict();

const groupParticipantInputSchema = groupRuntimeInputSchema.extend({
  participantWids: z.array(z.string().trim().min(1)).min(1)
}).strict();

const communityChildCreateInputSchema = groupRuntimeInputSchema.extend({
  title: z.string().trim().min(1),
  creatorParticipantIdentityId: z.string().trim().min(1),
  participantWids: z.array(z.string().trim().min(1)).default([]),
  scopeId: z.string().trim().min(1).optional()
}).strict();

const communityDismantleInputSchema = groupRuntimeInputSchema.strict();

const nativeControlOperationInputSchema = z.object({
  operationId: z.string().trim().min(1).max(128),
  runtimeBindingId: z.string().trim().min(1)
}).strict();

const nativeControlMutationInputSchema = groupRuntimeInputSchema.extend({
  controlId: z.string().trim().min(1),
  chatId: groupChatIdSchema,
  value: z.unknown().optional(),
  confirm: z.boolean().optional()
}).strict();

const nativeControlBulkMutationInputSchema = groupRuntimeInputSchema.extend({
  controlId: z.string().trim().min(1),
  targetChatIds: z.array(groupChatIdSchema).min(1),
  value: z.unknown().optional(),
  dryRun: z.boolean().optional(),
  continueOnError: z.boolean().optional(),
  confirm: z.boolean().optional()
}).strict();

type LanguageGenerateInput = z.infer<typeof actionSchemas.languageGenerate> & { runtimeBindingId: string };

interface GroupBindingOption {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  envFile?: string | undefined;
  label: string;
  whatsAppSessionDisplayName?: string | null | undefined;
  whatsAppAccountDisplayName?: string | null | undefined;
  runtimeBindingDisplayName?: string | null | undefined;
}

interface RuntimeBridgeActionTarget {
  envFile?: string | undefined;
  whatsAppSessionId: string;
  runtimeBindingId: string;
  whatsAppAccountId: string;
  appBaseUrl: string;
  token: string;
}

interface SelectedRuntimeContext {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  envFile?: string | undefined;
}

interface ArchiveHistoryCandidateScope {
  id: string;
  name: string;
  kind: string;
}

type ArchiveHistoryCandidateCategory = 'scoped' | 'unscoped-managed' | 'unmanaged-group' | 'private';

interface ArchiveHistoryCandidate {
  chatId: string;
  chatDisplayName: string;
  context: 'group' | 'private';
  category: ArchiveHistoryCandidateCategory;
  knownType?: KnownTypeFilter | undefined;
  scoped: boolean;
  scopes: ArchiveHistoryCandidateScope[];
  archivedMessageCount: number;
  ledgerMessageCount: number;
  firstMessageAt?: Date | null | undefined;
  lastMessageAt?: Date | null | undefined;
  groupId?: string | undefined;
  enrollmentStatus?: string | null | undefined;
  managementMode?: string | null | undefined;
  retired: boolean;
}

interface PrivateHistoryCandidateIdentityDetails {
  knownTypes: Map<string, KnownTypeFilter>;
  displayNames: Map<string, string>;
}

interface OperatorConsoleOperationsServiceDeps {
  runtimeBridgeTarget?: ((envFile?: string | undefined) => RuntimeBridgeActionTarget) | undefined;
  publicOrigin?: string | undefined;
  operatorConsoleOwnerUserId?: string | undefined;
  identityAddresses?: Pick<IdentityAddressService, 'ensureIdentity' | 'resolveStableIdentity'> | undefined;
  nativeControlOperations?: NativeControlOperationService | undefined;
}

const RUNTIME_BRIDGE_LIVE_DETAIL_ACTION_TIMEOUT_MS = 12_000;
const DURABLE_OPERATION_BRIDGE_RETRY_MS = 3_000;
const DURABLE_OPERATION_BRIDGE_RETRY_LIMIT = 100;
const DURABLE_NATIVE_CONTROL_IDS = new Set([
  'community.dismantle',
  'group.dismantle'
]);

export class OperatorConsoleOperationsService {
  private readonly groups: GroupManager;
  private readonly scopes: ScopeManager;
  private readonly permissions: PermissionManager;
  private readonly ownerManager: OwnerManager;
  private readonly subownerManager: SubownerManager;
  private readonly accountManager: AccountManager;
  private readonly audit: AuditService;
  private readonly ops: OpsService;
  private readonly pluginStore: PluginStoreService;
  private readonly settings: BotSettingsService;
  private readonly chatArchive: ChatArchiveService;
  private readonly chatArchiveAccess: ChatArchiveAccessService;
  private readonly chatArchiveExporter: ChatArchiveExportService;
  private readonly runtimeConfig: RuntimeConfigService;
  private readonly providerMethods: OperatorConsoleProviderMethodService;
  private readonly identityAddresses: Pick<IdentityAddressService, 'ensureIdentity' | 'resolveStableIdentity'>;
  private readonly operatorConsoleOwnerUserId: string;
  private readonly operatorConsoleActorWid: string;
  private readonly nativeControlOperations: NativeControlOperationService;
  private readonly migratedOfficialPluginRuntimeIds = new Set<string>();

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly config: AppConfig = loadConfig(),
    private readonly repoRoot: string = process.cwd(),
    private readonly deps: OperatorConsoleOperationsServiceDeps = {}
  ) {
    this.groups = new GroupManager(db, new PrismaAuditLogger(db), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.scopes = new ScopeManager(db, config.WHATSAPP_ACCOUNT_ID);
    this.permissions = new PermissionManager(db, new PrismaAuditLogger(db), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.ownerManager = new OwnerManager(config, db, new PrismaAuditLogger(db), new I18nService({
      db,
      whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID
    }));
    this.subownerManager = new SubownerManager(db, new PrismaAuditLogger(db), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.accountManager = new AccountManager(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.audit = new AuditService(db);
    this.ops = new OpsService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.pluginStore = new PluginStoreService(db, config);
    this.settings = new BotSettingsService(db);
    this.chatArchive = new ChatArchiveService(db, config.WHATSAPP_ACCOUNT_ID, {
      mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
      runtimeBindingId: config.RUNTIME_BINDING_ID
    });
    this.chatArchiveAccess = new ChatArchiveAccessService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.chatArchiveExporter = new ChatArchiveExportService(this.chatArchive, this.chatArchiveAccess);
    this.runtimeConfig = new RuntimeConfigService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.providerMethods = new OperatorConsoleProviderMethodService(db, repoRoot);
    this.identityAddresses = deps.identityAddresses ?? new IdentityAddressService(db);
    this.operatorConsoleOwnerUserId = z.string().uuid().parse(
      deps.operatorConsoleOwnerUserId ?? process.env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID
    );
    this.operatorConsoleActorWid = operatorConsoleActorWid(this.operatorConsoleOwnerUserId);
    this.nativeControlOperations = deps.nativeControlOperations ?? new NativeControlOperationRunner(this.db, {
      execute: (operation) => this.executeDurableNativeControlOperation(operation),
      isComplete: durableDismantleResultComplete,
      onSucceeded: (operation, operationId, result) => this.recordNativeControlAudit({
        runtimeBindingId: operation.runtimeBindingId,
        chatId: operation.chatId,
        controlId: operation.controlId,
        bulk: Boolean(operation.bulkId),
        ...(operation.bulkId ? { bulkId: operation.bulkId } : {}),
        operationId,
        result
      }),
      onFailed: (operation, operationId, error) => this.recordNativeControlFailureAudit({
        runtimeBindingId: operation.runtimeBindingId,
        chatId: operation.chatId,
        controlId: operation.controlId,
        bulk: Boolean(operation.bulkId),
        ...(operation.bulkId ? { bulkId: operation.bulkId } : {}),
        operationId,
        error
      })
    });
  }

  async providerMethodCatalog(): Promise<unknown> {
    return this.providerMethods.catalog();
  }

  async createProviderMethodWorkItem(body: unknown): Promise<unknown> {
    const result = await this.providerMethods.createWorkItem(body);
    await this.auditOperatorConsoleSystemAction('operator_console.providers.method_work_item.approved', {
      providerId: result.workItem.providerId,
      upstreamMethod: result.workItem.upstreamMethod,
      workItemId: result.workItem.id,
      whatsAppAccountId: result.workItem.whatsAppAccountId
    });
    return result;
  }

  async providerMethodPolicy(whatsAppAccountId: string): Promise<unknown> {
    return this.providerMethods.policy(whatsAppAccountId);
  }

  async saveProviderMethodPolicy(whatsAppAccountId: string, body: unknown): Promise<unknown> {
    const result = await this.providerMethods.savePolicy(whatsAppAccountId, body);
    await this.auditOperatorConsoleSystemAction('operator_console.providers.method_policy.saved', {
      whatsAppAccountId,
      providerId: isRecord(body) ? body.providerId : undefined,
      methodName: isRecord(body) ? body.methodName : undefined
    });
    return result;
  }

  async databaseStatus(): Promise<OperatorConsoleDatabaseStatus> {
    try {
      const rows = await this.db.$queryRaw<Array<{ table_name: string }>>`
        SELECT table_name
        FROM information_schema.tables
        WHERE table_schema = 'public'
          AND table_name IN (${Prisma.join(REQUIRED_OPERATOR_CONSOLE_TABLES)})
      `;
      const existing = new Set(rows.map((row) => row.table_name));
      const missingTables = REQUIRED_OPERATOR_CONSOLE_TABLES.filter((table) => !existing.has(table));
      if (missingTables.length > 0) {
        return {
          ok: false,
          connected: true,
          migrated: false,
          reason: 'schema-missing',
          message: `Database schema is missing required table(s): ${missingTables.join(', ')}. Run npm run prisma:migrate.`,
          missingTables
        };
      }
      return {
        ok: true,
        connected: true,
        migrated: true
      };
    } catch (error) {
      return {
        ok: false,
        connected: false,
        migrated: false,
        reason: 'unreachable',
        message: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async groupsList(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      filter: z.string().optional()
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { ok: true, groups: [], database };
    }
    return this.groupManagerForRuntime(context).listGroups(parsed.filter);
  }

  async groupCommunityTree(input: unknown = {}) {
    const parsed = groupTreeInputSchema.parse(input ?? {});
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { ok: true, groups: [], communities: [], standaloneGroups: [], orphanChildGroups: [], bindings: [], selectedBinding: null, database };
    }
    const bindings = await this.groupBindingOptions();
    const selectedBinding = await this.resolveGroupBinding(parsed, bindings);
    const tree = await this.groupManagerForBinding(selectedBinding).communityTree(parsed.filter, {
      includeInactive: parsed.includeInactive === true
    });
    return {
      ...tree,
      bindings,
      selectedBinding,
      database
    };
  }

  async groupLiveDetail(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupRuntimeInputSchema).parse(input ?? {});
    try {
      return await this.executeRuntimeBridgeActionForBinding('group.liveDetail', { chatId: parsed.chatId }, parsed.runtimeBindingId);
    } catch (error) {
      let status = null;
      let fallbackError: unknown;
      try {
        const binding = await this.resolveGroupBinding({ runtimeBindingId: parsed.runtimeBindingId });
        status = await this.groupManagerForBinding(binding).getGroupStatus(parsed.chatId);
      } catch (cacheError) {
        fallbackError = cacheError;
      }
      return {
        status,
        metadata: undefined,
        participants: [],
        capabilities: undefined,
        contacts: [],
        liveError: fallbackError
          ? `${errorMessageText(error)} Cached group status is also unavailable: ${errorMessageText(fallbackError)}`
          : errorMessageText(error)
      };
    }
  }

  async discoverGroupsForBinding(input: unknown = {}) {
    const parsed = groupRuntimeInputSchema.parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.discover', {}, parsed.runtimeBindingId);
  }

  async createWhatsappGroup(input: unknown = {}) {
    const parsed = groupCreateInputSchema.parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.create', {
      title: parsed.title,
      participantWids: uniqueStrings(parsed.participantWids),
      ...(parsed.scopeId ? { scopeId: parsed.scopeId } : {}),
      ...(parsed.autoSendInviteV4 !== undefined ? { autoSendInviteV4: parsed.autoSendInviteV4 } : {})
    }, parsed.runtimeBindingId);
  }

  async createWhatsappCommunity(input: unknown = {}) {
    const parsed = communityCreateInputSchema.parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('community.create', {
      title: parsed.title,
      ...(parsed.description ? { description: parsed.description } : {})
    }, parsed.runtimeBindingId);
  }

  async updateWhatsappGroupSettings(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupSettingsInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.settings.update', {
      chatId: parsed.chatId,
      ...(parsed.subject !== undefined ? { subject: parsed.subject } : {}),
      ...(parsed.description !== undefined ? { description: parsed.description } : {}),
      ...(parsed.messagesAdminsOnly !== undefined ? { messagesAdminsOnly: parsed.messagesAdminsOnly } : {}),
      ...(parsed.infoAdminsOnly !== undefined ? { infoAdminsOnly: parsed.infoAdminsOnly } : {})
    }, parsed.runtimeBindingId);
  }

  async revokeWhatsappGroupInvite(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupRuntimeInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.invite.revoke', { chatId: parsed.chatId }, parsed.runtimeBindingId);
  }

  async addWhatsappGroupParticipants(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupParticipantInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.participants.add', {
      chatId: parsed.chatId,
      participantWids: uniqueStrings(parsed.participantWids)
    }, parsed.runtimeBindingId);
  }

  async removeWhatsappGroupParticipant(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.extend({
      participantWid: z.string().trim().min(1)
    }).merge(groupRuntimeInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.participants.remove', {
      chatId: parsed.chatId,
      participantWid: parsed.participantWid
    }, parsed.runtimeBindingId);
  }

  async setWhatsappGroupParticipantAdmin(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.extend({
      participantWid: z.string().trim().min(1),
      admin: z.boolean()
    }).merge(groupRuntimeInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding(parsed.admin ? 'group.participants.promote' : 'group.participants.demote', {
      chatId: parsed.chatId,
      participantWid: parsed.participantWid
    }, parsed.runtimeBindingId);
  }

  async leaveWhatsappGroup(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupRuntimeInputSchema).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('group.leaveLive', { chatId: parsed.chatId }, parsed.runtimeBindingId);
  }

  async dismantleWhatsappGroup(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupRuntimeInputSchema).parse(input ?? {});
    return this.queueNativeControlOperation({
      runtimeBindingId: parsed.runtimeBindingId,
      chatId: parsed.chatId,
      controlId: 'group.dismantle',
      actionId: 'native.group.dismantle',
      body: { controlId: 'group.dismantle', chatId: parsed.chatId, value: {} }
    });
  }

  async createWhatsappCommunityChildGroup(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.extend({
      body: communityChildCreateInputSchema
    }).parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('community.child.create', {
      title: parsed.body.title,
      creatorParticipantIdentityId: parsed.body.creatorParticipantIdentityId,
      participantWids: uniqueStrings(parsed.body.participantWids),
      parentCommunityChatId: parsed.chatId,
      ...(parsed.body.scopeId ? { scopeId: parsed.body.scopeId } : {})
    }, parsed.body.runtimeBindingId);
  }

  async unlinkWhatsappCommunityChild(input: unknown = {}) {
    const parsed = z.object({
      communityChatId: groupChatIdSchema,
      childChatId: groupChatIdSchema,
      runtimeBindingId: z.string().trim().min(1)
    }).strict().parse(input ?? {});
    return this.executeRuntimeBridgeActionForBinding('community.unlinkGroup', {
      communityChatId: parsed.communityChatId,
      childChatId: parsed.childChatId
    }, parsed.runtimeBindingId);
  }

  async dismantleWhatsappCommunity(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(communityDismantleInputSchema).parse(input ?? {});
    return this.queueNativeControlOperation({
      runtimeBindingId: parsed.runtimeBindingId,
      chatId: parsed.chatId,
      controlId: 'community.dismantle',
      actionId: 'native.community.dismantle',
      body: { controlId: 'community.dismantle', chatId: parsed.chatId, value: {} }
    });
  }

  async nativeControlOperation(input: unknown = {}) {
    const parsed = nativeControlOperationInputSchema.parse(input ?? {});
    const operation = await this.nativeControlOperations.status(parsed.operationId, parsed.runtimeBindingId);
    if (!operation) {
      throw httpError(404, `Unknown native control operation: ${parsed.operationId}`);
    }
    return operation;
  }

  async recoverNativeControlOperations(): Promise<number> {
    return this.nativeControlOperations.recover();
  }

  async nativeControlCatalog(_input: unknown = {}) {
    return {
      generatedAt: new Date().toISOString(),
      controls: NATIVE_CONTROL_CATALOG
    };
  }

  async mutateNativeControl(input: unknown = {}) {
    const parsed = nativeControlMutationInputSchema.parse(input ?? {});
    const descriptor = nativeControlById(parsed.controlId);
    if (!descriptor) {
      throw httpError(404, `Unknown native WhatsApp control: ${parsed.controlId}`);
    }
    if (!descriptor.runtimeActionId) {
      throw httpError(501, descriptor.unsupportedReason ?? `Native WhatsApp control is not implemented: ${descriptor.id}`);
    }
    if (descriptor.dangerous && parsed.confirm !== true) {
      throw httpError(409, `Confirmation is required before mutating ${descriptor.label}.`);
    }
    const value = parseNativeControlValue(descriptor, parsed.value);
    const availability = await this.nativeControlAvailabilityForTarget(parsed.runtimeBindingId, parsed.chatId, descriptor.id);
    if (!availability.enabled) {
      throw httpError(409, availability.reason ?? `${descriptor.label} is not available for ${parsed.chatId}.`);
    }
    if (DURABLE_NATIVE_CONTROL_IDS.has(descriptor.id)) {
      let operation: NativeControlOperationSnapshot;
      try {
        operation = await this.queueNativeControlOperation({
          runtimeBindingId: parsed.runtimeBindingId,
          chatId: parsed.chatId,
          controlId: descriptor.id,
          actionId: descriptor.runtimeActionId,
          body: {
            controlId: descriptor.id,
            chatId: parsed.chatId,
            value
          }
        });
      } catch (error) {
        await this.recordNativeControlFailureAudit({
          runtimeBindingId: parsed.runtimeBindingId,
          chatId: parsed.chatId,
          controlId: descriptor.id,
          bulk: false,
          error
        });
        throw error;
      }
      return {
        controlId: descriptor.id,
        chatId: parsed.chatId,
        status: operation.status === 'succeeded'
          ? nativeControlMutationStatus(operation.result)
          : operation.status,
        result: operation
      };
    }
    let result: unknown;
    try {
      result = await this.executeRuntimeBridgeActionForBinding(descriptor.runtimeActionId, {
        controlId: descriptor.id,
        chatId: parsed.chatId,
        value
      }, parsed.runtimeBindingId);
    } catch (error) {
      await this.recordNativeControlFailureAudit({
        runtimeBindingId: parsed.runtimeBindingId,
        chatId: parsed.chatId,
        controlId: descriptor.id,
        bulk: false,
        error
      });
      throw error;
    }
    await this.recordNativeControlAudit({
      runtimeBindingId: parsed.runtimeBindingId,
      chatId: parsed.chatId,
      controlId: descriptor.id,
      bulk: false,
      result
    });
    const status = nativeControlMutationStatus(result);
    return {
      controlId: descriptor.id,
      chatId: parsed.chatId,
      status,
      result
    };
  }

  async bulkMutateNativeControl(input: unknown = {}) {
    const parsed = nativeControlBulkMutationInputSchema.parse(input ?? {});
    const descriptor = nativeControlById(parsed.controlId);
    if (!descriptor) {
      throw httpError(404, `Unknown native WhatsApp control: ${parsed.controlId}`);
    }
    if (!descriptor.bulkSupported) {
      throw httpError(409, `${descriptor.label} is not marked safe for bulk mutation.`);
    }
    if (!descriptor.runtimeActionId) {
      throw httpError(501, descriptor.unsupportedReason ?? `Native WhatsApp control is not implemented: ${descriptor.id}`);
    }
    if (descriptor.dangerous && parsed.confirm !== true && parsed.dryRun !== true) {
      throw httpError(409, `Confirmation is required before mutating ${descriptor.label}.`);
    }
    const value = parseNativeControlValue(descriptor, parsed.value);
    const dryRun = parsed.dryRun === true;
    const continueOnError = parsed.continueOnError !== false;
    const targetChatIds = uniqueStrings(parsed.targetChatIds);
    const bulkId = `native-control-${Date.now()}-${randomBytes(4).toString('hex')}`;
    await new PrismaAuditLogger(this.db).record({
      action: dryRun ? 'whatsapp.native_control.bulk.dry_run' : 'whatsapp.native_control.bulk.started',
      targetJson: {
        bulkId,
        runtimeBindingId: parsed.runtimeBindingId,
        controlId: descriptor.id,
        targetCount: targetChatIds.length
      },
      metadataJson: summarizeNativeControlValue(value)
    });

    const results = [];
    for (const chatId of targetChatIds) {
      try {
        const availability = await this.nativeControlAvailabilityForTarget(parsed.runtimeBindingId, chatId, descriptor.id);
        if (!availability.enabled) {
          results.push({
            chatId,
            status: 'skipped',
            reason: availability.reason ?? `${descriptor.label} is not available for this target.`
          });
          continue;
        }
        if (dryRun) {
          results.push({ chatId, status: 'would_run' });
          continue;
        }
        if (DURABLE_NATIVE_CONTROL_IDS.has(descriptor.id)) {
          const operation = await this.queueNativeControlOperation({
            runtimeBindingId: parsed.runtimeBindingId,
            chatId,
            controlId: descriptor.id,
            actionId: descriptor.runtimeActionId,
            body: { controlId: descriptor.id, chatId, value },
            bulkId
          });
          results.push({ chatId, status: operation.status, result: operation });
          continue;
        }
        const result = await this.executeRuntimeBridgeActionForBinding(descriptor.runtimeActionId, {
          controlId: descriptor.id,
          chatId,
          value
        }, parsed.runtimeBindingId);
        await this.recordNativeControlAudit({
          runtimeBindingId: parsed.runtimeBindingId,
          chatId,
          controlId: descriptor.id,
          bulk: true,
          bulkId,
          result
        });
        results.push({ chatId, status: nativeControlMutationStatus(result), result });
      } catch (error) {
        await this.recordNativeControlFailureAudit({
          runtimeBindingId: parsed.runtimeBindingId,
          chatId,
          controlId: descriptor.id,
          bulk: true,
          bulkId,
          error
        });
        results.push({ chatId, status: 'failed', reason: errorMessageText(error) });
        if (!continueOnError) {
          break;
        }
      }
    }

    return {
      bulkId,
      dryRun,
      controlId: descriptor.id,
      targetCount: targetChatIds.length,
      results,
      summary: summarizeNativeBulkResults(results)
    };
  }

  async updateGroupEnrollment(input: unknown = {}) {
    const parsed = groupEnrollmentMutationSchema.parse(input ?? {});
    const groups = await this.groupManagerForManagementTarget(parsed);
    switch (parsed.action) {
      case 'enroll':
        return groups.registerManagedGroup(parsed.chatId, this.operatorConsoleActorWid, parsed.displayName);
      case 'unenroll': {
        const group = await groups.unenrollManagedGroup(parsed.chatId, this.operatorConsoleActorWid);
        if (!group) {
          throw httpError(404, `Unknown group: ${parsed.chatId}`);
        }
        return group;
      }
      case 'ignore':
        return groupStateMutationOrThrow(await groups.ignoreGroup(parsed.chatId, this.operatorConsoleActorWid));
      case 'unignore':
        return groupStateMutationOrThrow(await groups.unignoreGroup(parsed.chatId, this.operatorConsoleActorWid));
      case 'restore':
        return groupStateMutationOrThrow(await groups.restoreGroup(parsed.chatId, this.operatorConsoleActorWid));
      case 'markLeft':
        await groups.markLeft(parsed.chatId);
        return groups.getGroupStatus(parsed.chatId);
    }
  }

  async updateGroupManagementMode(input: unknown = {}) {
    const parsed = groupModeMutationSchema.parse(input ?? {});
    const groups = await this.groupManagerForManagementTarget(parsed);
    await groups.setMode(parsed.chatId, parsed.mode);
    return groups.getGroupStatus(parsed.chatId);
  }

  async attachGroupScope(input: unknown = {}) {
    const parsed = groupScopeMutationSchema.parse(input ?? {});
    const groups = await this.groupManagerForManagementTarget(parsed);
    await groups.attach(parsed.scopeId, parsed.chatId, parsed.displayName);
    return groups.getGroupStatus(parsed.chatId);
  }

  async detachGroupScope(input: unknown = {}) {
    const parsed = groupScopeMutationSchema.parse(input ?? {});
    const groups = await this.groupManagerForManagementTarget(parsed);
    const count = await groups.detach(parsed.scopeId, parsed.chatId);
    return {
      count,
      group: await groups.getGroupStatus(parsed.chatId)
    };
  }

  async scopesList(input: unknown = {}) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.scopeManagerForRuntime(context).listScopes();
  }

  async scopesDump(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.merge(optionalScopeIdSchema).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    await this.migrateOfficialPluginIdsForRuntime(context);
    return this.scopeManagerForRuntime(context).dumpScopes(parsed.scopeId) ?? [];
  }

  async scopeConsoleDetail(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      scopeId: z.string().trim().min(1)
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return null;
    }
    await this.migrateOfficialPluginIdsForRuntime(context);
    return this.scopeManagerForRuntime(context).getConsoleScope(parsed.scopeId);
  }

  async scopeTree(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      rootScopeId: z.string().trim().min(1).optional()
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { roots: [], database };
    }
    return this.scopeManagerForRuntime(context).buildTree(parsed.rootScopeId);
  }

  async pluginStoreOverview(input: unknown = {}) {
    const parsed = z.object({ runtimeBindingId: optionalRuntimeBindingIdSchema }).parse(input ?? {});
    const context = parsed.runtimeBindingId ? await this.resolveRuntimeContext(parsed) : undefined;
    const database = await this.databaseStatus();
    if (!database.ok) {
      return {
        generatedAt: new Date().toISOString(),
        coreApiVersion: '',
        policy: {
          allowSideload: true,
          allowLocalDev: this.config.PLUGIN_ALLOW_LOCAL_DEV,
          allowUnverifiedLoad: true,
          trustedKeyCount: 0
        },
        registries: [],
        plugins: [],
        installations: [],
        instances: [],
        skippedRuntimePlugins: [],
        database
      };
    }
    return this.pluginStore.getStore(context);
  }

  async workflowActionMetadata(input: unknown = {}) {
    const query = z.object({ runtimeBindingId: optionalRuntimeBindingIdSchema, scopeId: z.string().min(1).optional() }).parse(input);
    if (query.runtimeBindingId) await this.resolveRuntimeContext(query);
    const installations = await this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, orderBy: { installedAt: 'desc' } });
    const instances = query.scopeId ? await this.db.pluginInstance.findMany({ where: { scopeId: query.scopeId, enabled: true } }) : undefined;
    const seen = new Set<string>();
    return { actions: installations.flatMap((installation) => {
      if (seen.has(installation.pluginId) || (instances && !instances.some((instance) => instance.pluginId === installation.pluginId))) return [];
      seen.add(installation.pluginId);
      const manifest = pluginPackageManifestSchema.safeParse(installation.packageManifestJson);
      if (!manifest.success) return [];
      const defaults = BUNDLED_PLUGINS.find((plugin) => plugin.manifest.pluginId === installation.pluginId)?.manifest.defaultMessages ?? {};
      return manifest.data.workflowActions.filter((action) => action.sources.includes('poll_outcome')).map((action) => ({ ...action,
        pluginId: installation.pluginId, label: defaults[action.titleKey] ?? `${manifest.data.name}: ${action.actionId.split('.').at(-1)}`,
        description: defaults[action.descriptionKey] ?? manifest.data.description }));
    }) };
  }

  async pluginStoreDetail(pluginId: string, input: unknown = {}) {
    const parsed = z.object({ runtimeBindingId: optionalRuntimeBindingIdSchema }).parse(input ?? {});
    const context = parsed.runtimeBindingId ? await this.resolveRuntimeContext(parsed) : undefined;
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { plugin: null, registryVersions: [], installation: null, packageManifest: null, enabledScopes: [], dependencyStatus: [], database };
    }
    return this.pluginStore.getPlugin(pluginId, context);
  }

  async pluginRegistrySources() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.pluginStore.listRegistrySources();
  }

  async addPluginRegistrySource(input: Parameters<PluginStoreService['addRegistrySource']>[0]) {
    return this.pluginStore.addRegistrySource(input);
  }

  async updatePluginRegistrySource(id: string, input: Parameters<PluginStoreService['updateRegistrySource']>[1]) {
    return this.pluginStore.updateRegistrySource(id, input);
  }

  async deletePluginRegistrySource(id: string) {
    return this.pluginStore.deleteRegistrySource(id);
  }

  async checkPluginRegistrySource(id: string) {
    return (await this.pluginStore.checkRegistrySource(id)).status;
  }

  async installPlugin(input: { pluginId: string; version?: string | undefined }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.install(input.pluginId, actorIdentityId, input.version);
  }

  async updatePlugin(input: { pluginId: string; version?: string | undefined }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.update(input.pluginId, actorIdentityId, input.version);
  }

  async removePlugin(input: { pluginId: string; force?: boolean | undefined; purgeData?: boolean | undefined }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.remove(input.pluginId, actorIdentityId, input.force, input.purgeData);
  }

  async abandonPluginRemovalConsumer(input: {
    pluginId: string;
    consumerKey: string;
    processInstanceId: string;
  }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.abandonRemovalConsumer(
      input.pluginId,
      actorIdentityId,
      input.consumerKey,
      input.processInstanceId
    );
  }

  async abandonPluginRemovalConsumers(input: {
    pluginId: string;
    consumers: Array<{ consumerKey: string; processInstanceId: string }>;
  }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.abandonRemovalConsumers(
      input.pluginId,
      actorIdentityId,
      input.consumers
    );
  }

  async verifyPlugin(input: { pluginId: string }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.verify(input.pluginId, actorIdentityId);
  }

  async trustPlugin(input: { pluginId: string; trustLevel: 'VERIFIED' | 'LOCAL_DEV' | 'UNSAFE' }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.trust(input.pluginId, actorIdentityId, input.trustLevel);
  }

  async sideloadPlugin(input: { sourceKind: string; sourceUri: string; trustLevel?: 'VERIFIED' | 'LOCAL_DEV' | 'UNSAFE' | undefined }) {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    return this.pluginStore.sideload(input, actorIdentityId);
  }

  async enablePluginScope(input: { pluginId: string; scopeId: string; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    const result = await this.pluginStore.enable(input.pluginId, input.scopeId, context);
    const configurationEffect = await this.runPluginConfigurationAction(context.runtimeBindingId, input.pluginId);
    if (configurationEffect !== undefined) return { ...result, configurationEffect };
    if (input.pluginId !== SEND_GROUP_HISTORY_PLUGIN_ID) {
      return result;
    }

    const manager = await this.pluginStore.createPluginManager(context);
    const config = parseSendGroupHistoryConfig((await manager.resolveConfig(input.pluginId, input.scopeId)).config);
    if (!config.ensureArchivePolicy) {
      return {
        ...result,
        archiveHistoryPreparation: await this.sendGroupHistoryPreparationState({
          runtimeBindingId: context.runtimeBindingId,
          scopeId: input.scopeId
        })
      };
    }

    const archivePolicy = await this.ensureSendGroupHistoryPolicy({
      runtimeBindingId: context.runtimeBindingId,
      scopeId: input.scopeId
    });
    return {
      ...result,
      archivePolicy,
      archiveHistoryPreparation: await this.sendGroupHistoryPreparationState({
        runtimeBindingId: context.runtimeBindingId,
        scopeId: input.scopeId
      })
    };
  }

  async disablePluginScope(input: { pluginId: string; scopeId: string; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    return this.pluginStore.disable(input.pluginId, input.scopeId, context);
  }

  async configurePluginScope(input: { pluginId: string; scopeId: string; config?: unknown; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    const result = await this.pluginStore.configure(input.pluginId, input.scopeId, input.config ?? {}, context);
    const configurationEffect = await this.runPluginConfigurationAction(context.runtimeBindingId, input.pluginId);
    return configurationEffect === undefined ? result : { ...result, configurationEffect };
  }

  async runPluginConfigurationAction(runtimeBindingId: string, pluginId: string): Promise<unknown> {
    try {
      const context = await this.resolveRuntimeContext({ runtimeBindingId });
      const manager = await this.pluginStore.createPluginManager(context);
      const manifest = manager.listManifests().find(candidate => candidate.pluginId === pluginId);
      if (!manifest?.configuration?.changedActionId) return undefined;
      validatePluginConfigurationMetadata(manifest);
      return await this.executeRuntimeBridgeActionForBinding(
        manifest.configuration.changedActionId,
        {},
        runtimeBindingId
      );
    } catch (error) {
      return {
        ok: false,
        warning: error instanceof Error ? error.message : String(error)
      };
    }
  }

  async executeOperatorConsoleAction(actionId: string, body: unknown) {
    const action = OPERATOR_CONSOLE_ACTIONS.find((entry) => entry.id === actionId);
    if (!action) {
      throw httpError(404, `Unknown operator-console action: ${actionId}`);
    }
    if (action.status === 'runtime_bridge_required') {
      throw httpError(501, `Operator-console action ${actionId} requires the bot runtime bridge.`);
    }

    const actionBody = operatorActionBodyWithDefaults(action, body ?? {});
    const envelope = actionEnvelopeSchema.parse(actionBody);
    if (action.dangerous && envelope.confirm !== true) {
      throw httpError(409, `Operator-console action ${actionId} requires confirm=true.`);
    }

    const runtimeBody = actionId === 'chatArchive.replayNow' ||
      actionId === 'whatsapp.transport.pairing.request' ||
      actionId === 'whatsapp.transport.qr.start' ||
      actionId === 'whatsapp.transport.unpair' ||
      actionId === 'whatsapp.account.displayName.set' ||
      actionId === 'official.address-book-sync.backfill'
      ? runtimeBridgeActionBody(actionBody)
      : actionBody;
    const result = action.runtime === 'bot'
      ? await this.executeRuntimeBridgeActionForBinding(actionId, runtimeBody, (await this.resolveRuntimeContext(envelope)).runtimeBindingId)
      : await this.executeImplementedOperatorConsoleAction(actionId, actionBody);
    if (action.mutation !== 'none' && !isIdempotentPermissionReconcileNoop(actionId, result)) {
      await this.auditOperatorConsoleAction(actionId, actionBody);
    }
    return {
      ok: true,
      actionId,
      result
    };
  }

  private async executeImplementedOperatorConsoleAction(actionId: string, body: unknown): Promise<unknown> {
    switch (actionId) {
      case 'group.list': {
        return this.groupsList(body);
      }
      case 'group.status': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupStatus.parse(body);
        return this.groupManagerForRuntime(context).getGroupStatus(input.chatId);
      }
      case 'group.ignored': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).listIgnoredGroups();
      }
      case 'group.newScope': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupNewScope.parse(body);
        const scopeId = await this.groupManagerForRuntime(context).newScope(this.operatorConsoleActorWid, input.kind, input.name);
        return { scopeId };
      }
      case 'group.attach': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupScopeLink.parse(body);
        await this.groupManagerForRuntime(context).attach(input.scopeId, input.chatId);
        return { scopeId: input.scopeId, chatId: input.chatId, attached: true };
      }
      case 'group.detach': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupScopeLink.parse(body);
        const count = await this.groupManagerForRuntime(context).detach(input.scopeId, input.chatId);
        return { scopeId: input.scopeId, chatId: input.chatId, count };
      }
      case 'group.mode': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupMode.parse(body);
        await this.groupManagerForRuntime(context).setMode(input.chatId, input.mode);
        return { chatId: input.chatId, mode: input.mode };
      }
      case 'group.leave': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupChat.parse(body);
        await this.groupManagerForRuntime(context).markLeft(input.chatId);
        return { chatId: input.chatId, status: EnrollmentStatus.LEFT };
      }
      case 'group.restore': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).restoreGroup(actionSchemas.groupChat.parse(body).chatId, this.operatorConsoleActorWid);
      }
      case 'group.ignore': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).ignoreGroup(actionSchemas.groupChat.parse(body).chatId, this.operatorConsoleActorWid);
      }
      case 'group.unignore': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).unignoreGroup(actionSchemas.groupChat.parse(body).chatId, this.operatorConsoleActorWid);
      }
      case 'group.communityPolicy': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).getCommunityInheritancePolicy(actionSchemas.groupChat.parse(body).chatId);
      }
      case 'subowner.list': {
        const context = await this.runtimeContextFromBody(body);
        return this.subownerManagerForRuntime(context).listSubowners();
      }
      case 'subowner.grant': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.subownerTargets.parse(body);
        const results = [];
        const ownerManager = this.ownerManagerForRuntime(context);
        const ownerIdentityId = await this.boundOwnerIdentityId(ownerManager);
        for (const targetWid of input.targetWids) {
          results.push({ targetWid, granted: await ownerManager.grantSubownerByOwner(ownerIdentityId, targetWid) });
        }
        return { results };
      }
      case 'subowner.revoke': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.subownerTargets.parse(body);
        const results = [];
        const ownerManager = this.ownerManagerForRuntime(context);
        const ownerIdentityId = await this.boundOwnerIdentityId(ownerManager);
        for (const targetWid of input.targetWids) {
          results.push({ targetWid, revoked: await ownerManager.revokeSubownerByOwner(ownerIdentityId, targetWid) });
        }
        return { results };
      }
      case 'subowner.audit': {
        const context = await this.runtimeContextFromBody(body);
        return this.subownerManagerForRuntime(context).recentAudit(boundedLimit(actionSchemas.subownerAudit.parse(body).limit, 10, 100));
      }
      case 'account.inspect': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountTarget.parse(body);
        return this.accountManagerForRuntime(context).profile({
          wid: input.wid,
          transport: this.cachedContactTransport(),
          ...(input.scopeId ? { scopeId: input.scopeId } : {}),
          ...(input.groupId ? { groupId: input.groupId } : {})
        });
      }
      case 'account.sources': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountTarget.parse(body);
        return this.accountManagerForRuntime(context).sourceLines(input.wid);
      }
      case 'account.explain': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountTarget.parse(body);
        return {
          text: await this.accountManagerForRuntime(context).explain({
            wid: input.wid,
            transport: this.cachedContactTransport(),
            ...(input.scopeId ? { scopeId: input.scopeId } : {}),
            ...(input.groupId ? { groupId: input.groupId } : {})
          })
        };
      }
      case 'account.list': {
        const context = await this.runtimeContextFromBody(body);
        const accountManager = this.accountManagerForRuntime(context);
        const input = actionSchemas.accountList.parse(body);
        if (!input.mode) {
          return accountManager.listKnownAccountInventory(this.cachedContactTransport());
        }
        if (input.mode === 'known-type') {
          const value = parseKnownType(input.value);
          if (!value) {
            throw httpError(400, 'Expected value to be one of bot_admin, bot_group, or bot_contact.');
          }
          return accountManager.listKnownType(value, this.cachedContactTransport());
        }
        const accessPlane = parseAccessPlane(input.value);
        if (!accessPlane) {
          throw httpError(400, 'Expected value to be one of bot_admin, group_admin, or group_member.');
        }
        return accountManager.listAccessPlane(accessPlane, input.scopeId);
      }
      case 'account.setKnownType': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountKnownType.parse(body);
        return this.accountManagerForRuntime(context).setKnownType(input);
      }
      case 'account.setAccessPlane': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountAccessPlane.parse(body);
        return this.accountManagerForRuntime(context).setAccessPlane(input);
      }
      case 'account.setScopedRole': {
        const context = await this.runtimeContextFromBody(body);
        return this.setAccountScopedRole(actionSchemas.accountScopedRole.parse(body), this.permissionManagerForRuntime(context));
      }

      case 'scope.list':
        return this.scopesList(body);
      case 'scope.dump':
        return this.scopesDump(body);
      case 'scope.tree': {
        const input = optionalScopeIdSchema.parse(body);
        return this.scopeTree({ ...selectedRuntimeSchema.parse(body), ...(input.scopeId ? { rootScopeId: input.scopeId } : {}) });
      }
      case 'scope.duplicate': {
        const input = actionSchemas.scopeDuplicate.parse(body);
        const context = await this.runtimeContextFromBody(input);
        const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
        const runtimeConfig = this.runtimeConfigForRuntime(context);
        const archivePolicy = await runtimeConfig.chatArchivePolicy(this.configForRuntime(context));
        try {
          return await new ScopeDuplicationService(
            this.db,
            context.whatsAppAccountId,
            context.runtimeBindingId
          ).duplicate({
            sourceScopeId: input.sourceScopeId,
            name: input.name,
            copyPlugins: input.copyPlugins,
            copyLanguage: input.copyLanguage,
            copyArchivePolicy: input.copyArchivePolicy,
            copyGroups: input.copyGroups,
            copyAccess: input.copyAccess,
            copyIdentityPluginConfig: input.copyIdentityPluginConfig
          }, {
            actorIdentityId,
            actorWid: this.operatorConsoleActorWid,
            archivePolicy
          });
        } catch (error) {
          if (error instanceof ScopeDuplicationSourceNotFoundError) {
            throw httpError(404, error.message);
          }
          if (error instanceof ScopeDuplicationGlobalSourceError) {
            throw httpError(400, error.message);
          }
          if (error instanceof ScopeDuplicationRateLimitError) {
            throw httpError(429, error.message);
          }
          throw error;
        }
      }
      case 'scope.timezone': {
        const input = actionSchemas.scopeTimezone.parse(body);
        const context = await this.runtimeContextFromBody(input);
        const result = await this.scopeManagerForRuntime(context).setTimezone(input.scopeId, input.timezone);
        if (!result) throw httpError(404, `Unknown scope: ${input.scopeId}`);
        return result;
      }
      case 'scope.rename': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.scopeRename.parse(body);
        try {
          const result = await this.scopeManagerForRuntime(context).renameScope(input.scopeId, input.name);
          if (!result) {
            throw httpError(404, `Unknown scope: ${input.scopeId}`);
          }
          return result;
        } catch (error) {
          if (error instanceof ScopeRenameGlobalScopeError) {
            throw httpError(400, error.message);
          }
          throw error;
        }
      }
      case 'scope.delete': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.scopeDelete.parse(body);
        return this.scopeManagerForRuntime(context).deleteScope(input.scopeId, input);
      }

      case 'permission.roles': {
        const context = await this.runtimeContextFromBody(body);
        const permissions = this.permissionManagerForRuntime(context);
        await permissions.seedDefaults();
        return permissions.listRoles();
      }
      case 'permission.assignments':
        return (await this.permissionsView({ ...z.object({ filter: z.string().optional() }).parse(body), ...selectedRuntimeSchema.parse(body) })).assignments;
      case 'permission.overrides':
        return (await this.permissionsView({ ...z.object({ filter: z.string().optional() }).parse(body), ...selectedRuntimeSchema.parse(body) })).overrides;
      case 'permission.grant': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionRole.parse(body);
        await this.permissionManagerForRuntime(context).grantRole({ actorWid: this.operatorConsoleActorWid, ...input });
        return { ok: true, targetWid: input.targetWid, roleName: input.roleName, scopeId: input.scopeId };
      }
      case 'permission.revoke': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionRole.parse(body);
        const count = await this.permissionManagerForRuntime(context).revokeRole({ actorWid: this.operatorConsoleActorWid, ...input });
        return { ok: true, targetWid: input.targetWid, roleName: input.roleName, scopeId: input.scopeId, count };
      }
      case 'permission.allow': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionOverride.parse(body);
        return permissionActionResultOrThrow(await this.permissionManagerForRuntime(context).setOverride({
          actorWid: this.operatorConsoleActorWid,
          targetWid: input.targetWid,
          action: input.action,
          effect: PermissionEffect.ALLOW,
          ...(input.scopeId ? { scopeId: input.scopeId } : {}),
          ...(input.reason ? { reason: input.reason } : {})
        }));
      }
      case 'permission.reconcileAllows': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionAllowReconcile.parse(body);
        return permissionActionResultOrThrow(await this.permissionManagerForRuntime(context).reconcileAllows({
          actorWid: this.operatorConsoleActorWid,
          action: input.action,
          ...(input.previousAction ? { previousAction: input.previousAction } : {}),
          scopeId: input.scopeId,
          identityIds: input.identityIds,
          ...(input.reason ? { reason: input.reason } : {})
        }));
      }
      case 'permission.deny': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionOverride.parse(body);
        return permissionActionResultOrThrow(await this.permissionManagerForRuntime(context).setOverride({
          actorWid: this.operatorConsoleActorWid,
          targetWid: input.targetWid,
          action: input.action,
          effect: PermissionEffect.DENY,
          ...(input.scopeId ? { scopeId: input.scopeId } : {}),
          ...(input.reason ? { reason: input.reason } : {})
        }));
      }
      case 'permission.clearOverride': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionOverride.parse(body);
        return permissionActionResultOrThrow(await this.permissionManagerForRuntime(context).clearOverride({
          actorWid: this.operatorConsoleActorWid,
          targetWid: input.targetWid,
          action: input.action,
          ...(input.scopeId ? { scopeId: input.scopeId } : {})
        }));
      }
      case 'permission.effective': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionEffective.parse(body);
        return this.permissionManagerForRuntime(context).effectivePermissions(input.targetWid, input.scopeId);
      }
      case 'permission.matrix': {
        const context = await this.runtimeContextFromBody(body);
        const permissions = this.permissionManagerForRuntime(context);
        await permissions.seedDefaults();
        return { text: await permissions.permissionMatrix() };
      }
      case 'permission.whoCan': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionWhoCan.parse(body);
        return this.permissionManagerForRuntime(context).whoCan(input.action, input.scopeId);
      }
      case 'permission.why':
      case 'permission.simulate': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.permissionWhy.parse(body);
        return {
          text: await this.permissionManagerForRuntime(context).why(input.actorWid, input.action, input.scopeId, input.targetWid)
        };
      }

      case 'audit.recent':
        return this.auditRecent(actionSchemas.auditRecent.parse(body));
      case 'audit.search': {
        const input = actionSchemas.auditSearch.parse(body);
        return this.audit.searchAuditEvents({
          action: input.action,
          ...(input.actorWid ? { actorWid: input.actorWid } : {}),
          ...(input.target ? { target: input.target } : {}),
          ...(input.since ? { since: new Date(input.since) } : {}),
          ...(input.until ? { until: new Date(input.until) } : {}),
          limit: boundedLimit(input.limit, 50, 200)
        });
      }
      case 'audit.show':
        return this.audit.getAuditEvent(actionSchemas.auditShow.parse(body).id);

      case 'outbox.list':
        return this.outbox({ ...actionSchemas.outboxList.parse(body), ...selectedRuntimeSchema.parse(body) });
      case 'outbox.show': {
        const context = await this.runtimeContextFromBody(body);
        return this.opsForRuntime(context).getOutbox(actionSchemas.outboxShow.parse(body).id);
      }
      case 'outbox.retry': {
        const context = await this.runtimeContextFromBody(body);
        const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
        return this.retryOutboxForRuntime(context, {
          id: actionSchemas.outboxShow.parse(body).id,
          actorIdentityId
        });
      }

      case 'language.list':
        return this.languagePacks(body);
      case 'language.validate': {
        const context = await this.runtimeContextFromBody(body);
        return new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).validateDirectory(actionSchemas.languageSource.parse(body).sourcePath);
      }
      case 'language.install': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageInstall.parse(body);
        return new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).installFromDirectory(input.sourcePath, languageScope(input.scope));
      }
      case 'language.enable': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageLocaleScope.parse(body);
        const count = await new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).setPackLocaleEnabled(input.locale, true, languageScope(input.scope));
        return { locale: input.locale, count, enabled: true };
      }
      case 'language.disable': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageLocaleScope.parse(body);
        const count = await new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).setPackLocaleEnabled(input.locale, false, languageScope(input.scope));
        return { locale: input.locale, count, enabled: false };
      }
      case 'language.uninstall': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageLocaleScope.parse(body);
        const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
        return new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).uninstallLanguagePack({
          locale: input.locale,
          scope: languageScope(input.scope),
          actorIdentityId
        });
      }
      case 'language.set': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageSet.parse(body);
        const i18n = new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId });
        await i18n.loadInstalledLanguagePacks();
        await i18n.setLocalePreference(input.subjectKind, input.subjectId, input.locale);
        return { subjectKind: input.subjectKind, subjectId: input.subjectId, locale: input.locale };
      }
      case 'language.reload': {
        const context = await this.runtimeContextFromBody(body);
        const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
        return new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId }).reloadLanguagePacks({
          ...actionSchemas.languageReload.parse(body),
          actorIdentityId
        });
      }
      case 'language.status': {
        const context = await this.runtimeContextFromBody(body);
        const i18n = new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId });
        await i18n.loadInstalledLanguagePacks();
        return { defaultLocale: i18n.getDefaultLocale(), installedLocales: i18n.installedLocales() };
      }
      case 'language.generate':
        return this.generateLanguagePackForOperator({ ...actionSchemas.languageGenerate.parse(body), ...selectedRuntimeSchema.parse(body) });

      case 'plugin.list':
      case 'plugin.registry':
        return this.pluginStoreOverview();
      case 'plugin.install':
        return this.installPlugin(actionSchemas.pluginVersion.parse(body));
      case 'plugin.installSource':
        return this.sideloadPlugin(actionSchemas.pluginSource.parse(body));
      case 'plugin.update':
        return this.updatePlugin(actionSchemas.pluginVersion.parse(body));
      case 'plugin.remove':
        return this.removePlugin(actionSchemas.pluginRemove.parse(body));
      case 'plugin.removalAbandon':
        return this.abandonPluginRemovalConsumer(actionSchemas.pluginRemovalAbandon.parse(body));
      case 'plugin.enable':
        return this.enablePluginScope({ ...actionSchemas.pluginScope.parse(body), ...selectedRuntimeSchema.parse(body) });
      case 'plugin.disable':
        return this.disablePluginScope({ ...actionSchemas.pluginScope.parse(body), ...selectedRuntimeSchema.parse(body) });
      case 'plugin.config':
        return this.configurePluginScope({ ...actionSchemas.pluginConfig.parse(body), ...selectedRuntimeSchema.parse(body) });
      case 'plugin.configUnset': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginConfigUnset.parse(body);
        return (await this.pluginStore.createPluginManager(context)).unsetConfig(
          input.pluginId,
          input.scopeId,
          input.key,
          this.operatorConsoleActorWid
        );
      }
      case 'plugin.configReset': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginScope.parse(body);
        return (await this.pluginStore.createPluginManager(context)).resetConfig(
          input.pluginId,
          input.scopeId,
          this.operatorConsoleActorWid
        );
      }
      case 'plugin.status': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginScope.parse(body);
        return { text: await (await this.pluginStore.createPluginManager(context)).status(input.pluginId, input.scopeId) };
      }
      case 'official.send-group-history.ensureArchivePolicy':
        return this.ensureSendGroupHistoryPolicy(sendGroupHistoryScopeContextSchema.parse(body ?? {}));
      case 'plugin.verify':
        return this.verifyPlugin(actionSchemas.pluginId.parse(body));
      case 'plugin.trust':
        return this.trustPlugin(actionSchemas.pluginTrust.parse(body));
      case 'plugin.reload': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginReload.parse(body);
        return (await this.pluginStore.createPluginManager(context)).reload(input.pluginId);
      }
      case 'plugin.test': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginId.parse(body);
        const manifest = (await this.pluginStore.createPluginManager(context))
          .listManifests()
          .find((candidate) => candidate.pluginId === input.pluginId);
        if (!manifest) {
          return { ok: false, reason: 'unknown-plugin', pluginId: input.pluginId };
        }
        validatePluginManifest(manifest);
        manifest.configSchema.parse({});
        return { ok: true, pluginId: input.pluginId, version: manifest.version };
      }
      case 'plugin.explain': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginId.parse(body);
        return { text: (await this.pluginStore.createPluginManager(context)).explain(input.pluginId) };
      }
      default:
        throw httpError(501, `Operator-console action ${actionId} is not implemented.`);
    }
  }

  private languagePacksRoot(): string {
    return path.join(this.repoRoot, 'language-packs');
  }

  private resolveLanguagePackOutputPath(locale: string, outDir: string | undefined): string {
    const root = this.languagePacksRoot();
    const resolved = outDir
      ? path.resolve(this.repoRoot, outDir)
      : path.join(root, locale);
    if (!isPathInside(root, resolved) || resolved === root) {
      throw httpError(400, 'Language packs generated from the operator console must be written under language-packs/.');
    }
    return resolved;
  }

  private async languagePackTranslationOptions(input: LanguageGenerateInput): Promise<GenerateLanguagePackTranslationOptions | undefined> {
    if (input.translate !== true) {
      return undefined;
    }
    switch (input.provider ?? 'openai') {
      case 'openai': {
        const apiKeySetting = input.apiKeySetting ?? OPENAI_API_KEY_SETTING_KEY;
        const apiKey = await this.settings.getSecret(apiKeySetting, this.config);
        if (!apiKey) {
          throw httpError(400, `${apiKeySetting} BotSetting is required for OpenAI language-pack translation.`);
        }
        return {
          provider: new OpenAiTranslationProvider({
            apiKey,
            model: input.translationModel ?? DEFAULT_OPENAI_TRANSLATION_MODEL
          }),
          sourceLocale: input.sourceLocale,
          translateExisting: input.translateExisting,
          translateStale: input.translateStale,
          batchSize: input.translationBatchSize
        };
      }
      default:
        throw httpError(400, `Unknown translation provider: ${input.provider}`);
    }
  }

  private runtimeBridgeActionTarget(envFile?: string | undefined): RuntimeBridgeActionTarget {
    if (!this.deps.runtimeBridgeTarget) {
      throw httpError(503, 'The selected account runtime bridge resolver is unavailable.');
    }
    return this.deps.runtimeBridgeTarget(envFile);
  }

  private async runtimeContextFromBody(body: unknown): Promise<SelectedRuntimeContext> {
    const envelope = actionEnvelopeSchema.parse(body ?? {});
    return this.resolveRuntimeContext(envelope);
  }

  private async resolveRuntimeContext(input: { runtimeBindingId?: string | undefined }): Promise<SelectedRuntimeContext> {
    const runtimeBindingId = input.runtimeBindingId?.trim();
    if (!runtimeBindingId) {
      throw httpError(400, 'Select a bot before using this operation.');
    }
    const binding = await this.db.runtimeBinding.findUnique({
      where: { id: runtimeBindingId },
      select: {
        id: true,
        whatsAppSessionId: true,
        whatsAppAccountId: true,
        envFile: true
      }
    });
    if (!binding) {
      throw httpError(404, `Unknown bot: ${runtimeBindingId}`);
    }
    return {
      runtimeBindingId: binding.id,
      whatsAppSessionId: binding.whatsAppSessionId,
      whatsAppAccountId: binding.whatsAppAccountId,
      ...(binding.envFile ? { envFile: binding.envFile } : {})
    };
  }

  private configForRuntime(context: SelectedRuntimeContext): AppConfig {
    return {
      ...this.config,
      WHATSAPP_ACCOUNT_ID: context.whatsAppAccountId,
      RUNTIME_BINDING_ID: context.runtimeBindingId,
      WHATSAPP_SESSION_ID: context.whatsAppSessionId,
      ...(context.envFile ? { BOT_ENV_FILE: context.envFile } : {})
    };
  }

  private async migrateOfficialPluginIdsForRuntime(context: SelectedRuntimeContext): Promise<void> {
    if (this.migratedOfficialPluginRuntimeIds.has(context.runtimeBindingId)) {
      return;
    }
    const config = this.configForRuntime(context);
    await migrateOfficialPluginIds(this.db, {
      pluginDatabaseDir: config.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId
    });
    this.migratedOfficialPluginRuntimeIds.add(context.runtimeBindingId);
  }

  private groupManagerForRuntime(context: SelectedRuntimeContext): GroupManager {
    return new GroupManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId);
  }

  private scopeManagerForRuntime(context: SelectedRuntimeContext): ScopeManager {
    return new ScopeManager(this.db, context.whatsAppAccountId);
  }

  private permissionManagerForRuntime(context: SelectedRuntimeContext): PermissionManager {
    return new PermissionManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId);
  }

  private subownerManagerForRuntime(context: SelectedRuntimeContext): SubownerManager {
    return new SubownerManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId);
  }

  private accountManagerForRuntime(context: SelectedRuntimeContext): AccountManager {
    return new AccountManager(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private ownerManagerForRuntime(context: SelectedRuntimeContext): OwnerManager {
    return new OwnerManager(this.configForRuntime(context), this.db, new PrismaAuditLogger(this.db), new I18nService({
      db: this.db,
      whatsAppAccountId: context.whatsAppAccountId
    }));
  }

  private opsForRuntime(context: SelectedRuntimeContext): OpsService {
    return new OpsService(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private async retryOutboxForRuntime(
    context: SelectedRuntimeContext,
    input: { id: string; actorIdentityId: string }
  ) {
    const outboxQueue = createOutboxDeliveryQueue(this.configForRuntime(context));
    try {
      return await new OutboxService(
        this.db,
        new PrismaAuditLogger(this.db),
        context.runtimeBindingId,
        { wake: createOutboxWakeCallback(outboxQueue) }
      ).retryOutboxMessage(input);
    } finally {
      await outboxQueue.close();
    }
  }

  private runtimeConfigForRuntime(context: SelectedRuntimeContext): RuntimeConfigService {
    return new RuntimeConfigService(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private chatArchiveForRuntime(context: SelectedRuntimeContext): ChatArchiveService {
    return new ChatArchiveService(this.db, context.whatsAppAccountId, {
      mediaStore: new LocalChatArchiveMediaStore(this.config.MEDIA_STORAGE_DIR),
      runtimeBindingId: context.runtimeBindingId
    });
  }

  private chatArchiveAccessForRuntime(context: SelectedRuntimeContext): ChatArchiveAccessService {
    return new ChatArchiveAccessService(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private async eventsCommunityGroupForScope(
    context: SelectedRuntimeContext,
    scopeId: string
  ): Promise<OfficialEventsAdoptionOption | null> {
    const policyGroup = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        communityPolicy: {
          is: {
            enabled: true
          }
        },
        scopes: {
          some: {
            scopeId,
            directlyAttached: true
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    if (policyGroup) {
      return eventsGroupOption(policyGroup.chatId, policyGroup.displayName);
    }

    const scopeGroups = await this.db.scopeGroup.findMany({
      where: {
        scopeId,
        group: { runtimeBindingId: context.runtimeBindingId }
      },
      include: {
        group: {
          include: { communityMetadata: true }
        }
      }
    });
    const scopedCommunity = scopeGroups
      .map((link) => link.group)
      .find((group) => group.communityMetadata?.isCommunity === true);
    if (scopedCommunity) {
      return eventsGroupOption(scopedCommunity.chatId, scopedCommunity.displayName);
    }

    const scopedChatIds = new Set(scopeGroups.map((link) => link.group.chatId));
    const parentChatIds = uniqueStrings(scopeGroups
      .map((link) => link.group.communityMetadata?.linkedParentChatId ?? '')
      .filter((chatId) => chatId && !scopedChatIds.has(chatId)));
    if (!parentChatIds.length) {
      return null;
    }
    const parent = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        chatId: { in: parentChatIds }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return parent ? eventsGroupOption(parent.chatId, parent.displayName) : null;
  }

  private async eventsGroupOptionForChatId(
    context: SelectedRuntimeContext,
    chatId: string,
    fallbackLabel: string
  ): Promise<OfficialEventsAdoptionOption | null> {
    const normalizedChatId = chatId.trim().toLowerCase();
    if (!normalizedChatId) {
      return null;
    }
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: context.runtimeBindingId,
          chatId: normalizedChatId
        }
      },
      select: { chatId: true, displayName: true }
    });
    return eventsGroupOption(normalizedChatId, group?.displayName || fallbackLabel);
  }

  private async eventsAnnouncementGroupForCommunity(
    context: SelectedRuntimeContext,
    communityGroup: OfficialEventsAdoptionOption | null
  ): Promise<OfficialEventsAdoptionOption | null> {
    if (!communityGroup) {
      return null;
    }
    const announcementGroup = await this.db.groupRegistry.findFirst({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value,
            isCommunityAnnounce: true
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return announcementGroup
      ? eventsGroupOption(announcementGroup.chatId, announcementGroup.displayName)
      : communityGroup;
  }

  private async eventsAdoptionPollOptions(
    context: SelectedRuntimeContext,
    announcementGroup: OfficialEventsAdoptionOption | null
  ): Promise<OfficialEventsAdoptionOption[]> {
    if (!announcementGroup) {
      return [];
    }
    const rows = await this.db.waMessageSearchDocument.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        chatId: announcementGroup.value,
        messageType: 'poll_creation',
        redactedAt: null
      },
      include: {
        message: {
          select: {
            waMsgId: true,
            payloadJson: true
          }
        }
      },
      orderBy: { timestamp: 'desc' },
      take: 100
    });
    return rows.map((row) => ({
      value: row.message.waMsgId,
      label: pollTitleFromArchive(row.message.payloadJson, row.bodyText, row.message.waMsgId),
      chatId: row.chatId,
      timestamp: row.timestamp.toISOString()
    }));
  }

  private async eventsAdoptionGroupOptions(
    context: SelectedRuntimeContext,
    communityGroup: OfficialEventsAdoptionOption | null,
    announcementGroup: OfficialEventsAdoptionOption | null
  ): Promise<OfficialEventsAdoptionOption[]> {
    if (!communityGroup) {
      return [];
    }
    const excludedChatIds = new Set([communityGroup.value, announcementGroup?.value].filter((value): value is string => Boolean(value)));
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value
          }
        }
      },
      include: { communityMetadata: true },
      orderBy: { displayName: 'asc' }
    });
    return groups
      .filter((group) => !excludedChatIds.has(group.chatId))
      .filter((group) => group.communityMetadata?.isCommunityAnnounce !== true)
      .map((group) => eventsGroupOption(group.chatId, group.displayName));
  }

  private eventsAdoptionReconciliationEvents(
    context: SelectedRuntimeContext,
    scopeId: string,
    profileId: string
  ): { eventIdBySubgroupChatId: Map<string, string>; warnings: string[] } {
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      let events: StoredEventRecord[];
      try {
        events = listScopeEvents(eventsDatabase(registry), scopeId);
      } catch (error) {
        if (!isMissingPluginDatabaseTable(error)) {
          throw error;
        }
        return {
          eventIdBySubgroupChatId: new Map(),
          warnings: ['Adopted event reconciliation records are not available until the events plugin database is initialized.']
        };
      }

      const matchesBySubgroupChatId = new Map<string, string[]>();
      for (const event of events) {
        const subgroupChatId = event.subgroupChatId?.trim().toLowerCase() ?? '';
        if (
          event.scopeId !== scopeId
          || event.profileId !== profileId
          || event.origin !== 'adopted_group'
          || event.eventStatus !== 'active'
          || event.groupLifecycleStatus !== 'poll_closed'
          || !subgroupChatId
        ) {
          continue;
        }
        matchesBySubgroupChatId.set(subgroupChatId, [
          ...(matchesBySubgroupChatId.get(subgroupChatId) ?? []),
          event.id
        ]);
      }

      const eventIdBySubgroupChatId = new Map<string, string>();
      const warnings: string[] = [];
      for (const [subgroupChatId, eventIds] of matchesBySubgroupChatId) {
        if (eventIds.length === 1) {
          eventIdBySubgroupChatId.set(subgroupChatId, eventIds[0]!);
          continue;
        }
        warnings.push(`Multiple active adopted events match child group ${subgroupChatId}; resolve the duplicate records before completing adoption.`);
      }
      return { eventIdBySubgroupChatId, warnings };
    } finally {
      registry.closeAll();
    }
  }

  private async eventsCommunityChildGroupOptions(
    context: SelectedRuntimeContext,
    communityGroup: OfficialEventsAdoptionOption | null
  ): Promise<OfficialEventsAdoptionOption[]> {
    if (!communityGroup) {
      return [];
    }
    const groups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: { not: EnrollmentStatus.LEFT },
        communityMetadata: {
          is: {
            linkedParentChatId: communityGroup.value
          }
        }
      },
      orderBy: { displayName: 'asc' },
      select: { chatId: true, displayName: true }
    });
    return groups.map((group) => eventsGroupOption(group.chatId, group.displayName));
  }

  private async assertScopeForRuntime(context: SelectedRuntimeContext, scopeId: string): Promise<void> {
    const scope = await this.db.scope.findFirst({
      where: { id: scopeId, whatsAppAccountId: context.whatsAppAccountId },
      select: { id: true }
    });
    if (!scope) {
      throw httpError(404, `Unknown scope: ${scopeId}`);
    }
  }

  private async scopeLineageIds(context: SelectedRuntimeContext, scopeId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;

    while (currentScopeId) {
      if (visited.has(currentScopeId)) {
        throw httpError(409, `Scope tree cycle detected at ${currentScopeId}`);
      }
      visited.add(currentScopeId);
      const scope: { id: string; parentScopeId: string | null } | null = await this.db.scope.findFirst({
        where: { id: currentScopeId, whatsAppAccountId: context.whatsAppAccountId },
        select: { id: true, parentScopeId: true }
      });
      if (!scope) {
        throw httpError(404, `Unknown scope: ${currentScopeId}`);
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
  }

  private async scopeDescendantIds(context: SelectedRuntimeContext, scopeId: string): Promise<string[]> {
    await this.assertScopeForRuntime(context, scopeId);
    const result = [scopeId];
    let frontier = [scopeId];
    while (frontier.length > 0) {
      const children = await this.db.scope.findMany({
        where: {
          whatsAppAccountId: context.whatsAppAccountId,
          parentScopeId: { in: frontier }
        },
        select: { id: true }
      });
      frontier = children.map((scope) => scope.id);
      result.push(...frontier);
    }
    return uniqueStrings(result);
  }

  private async sendGroupHistoryGroups(context: SelectedRuntimeContext, scopeIds: string[]) {
    const communityGroups = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        communityPolicy: {
          is: {
            enabled: true
          }
        },
        scopes: {
          some: {
            scopeId: { in: scopeIds },
            directlyAttached: true
          }
        }
      },
      select: { chatId: true }
    });
    const communityChatIds = communityGroups.map((group) => group.chatId);
    return this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        enrollmentStatus: EnrollmentStatus.ENROLLED,
        OR: [
          { scopes: { some: { scopeId: { in: scopeIds } } } },
          ...(communityChatIds.length > 0
            ? [{ communityMetadata: { is: { linkedParentChatId: { in: communityChatIds } } } }]
            : [])
        ]
      },
      include: {
        communityMetadata: true,
        scopes: {
          orderBy: { id: 'asc' },
          include: {
            scope: {
              select: {
                id: true,
                name: true,
                kind: true
              }
            }
          }
        }
      },
      orderBy: [
        { displayName: 'asc' },
        { chatId: 'asc' }
      ]
    });
  }

  private groupManagerForBinding(binding: GroupBindingOption): GroupManager {
    return new GroupManager(this.db, new PrismaAuditLogger(this.db), binding.whatsAppAccountId, binding.runtimeBindingId);
  }

  private async groupManagerForManagementTarget(input: {
    runtimeBindingId: string;
  }): Promise<GroupManager> {
    return this.groupManagerForBinding(await this.resolveGroupBinding(input));
  }

  private async nativeControlAvailabilityForTarget(
    runtimeBindingId: string,
    chatId: string,
    controlId: string
  ): Promise<{ enabled: boolean; reason?: string | undefined }> {
    const detail = await this.executeRuntimeBridgeActionForBinding('group.liveDetail', { chatId }, runtimeBindingId);
    const detailRecord = isRecord(detail) ? detail : {};
    const nativeControls = isRecord(detailRecord.nativeControls) ? detailRecord.nativeControls : {};
    const controls = Array.isArray(nativeControls.controls) ? nativeControls.controls : [];
    const state = controls
      .filter(isRecord)
      .find((entry) => isRecord(entry.descriptor) && entry.descriptor.id === controlId);
    const availability = state && isRecord(state.availability) ? state.availability : undefined;
    if (!availability) {
      return { enabled: false, reason: 'Control is not applicable to this target.' };
    }
    return {
      enabled: availability.enabled === true,
      ...(typeof availability.reason === 'string' ? { reason: availability.reason } : {})
    };
  }

  private async queueNativeControlOperation(
    input: NativeControlOperationInput
  ): Promise<NativeControlOperationSnapshot> {
    const operation = await this.nativeControlOperations.start(input);
    try {
      const group = await this.db.groupRegistry.findUnique({
        where: {
          runtimeBindingId_chatId: {
            runtimeBindingId: input.runtimeBindingId,
            chatId: input.chatId
          }
        },
        select: { id: true }
      }).catch(() => null);
      await new PrismaAuditLogger(this.db).record({
        ...(group?.id ? { groupId: group.id } : {}),
        action: input.bulkId
          ? 'whatsapp.native_control.bulk.target_queued'
          : 'whatsapp.native_control.queued',
        targetJson: {
          runtimeBindingId: input.runtimeBindingId,
          chatId: input.chatId,
          controlId: input.controlId,
          operationId: operation.operationId,
          ...(input.bulkId ? { bulkId: input.bulkId } : {})
        },
        metadataJson: {
          status: operation.status,
          attempts: operation.attempts
        }
      });
    } catch (error) {
      logger.warn({
        operationId: operation.operationId,
        controlId: input.controlId,
        auditError: summarizeNativeControlFailure(error)
      }, 'Queued native WhatsApp control audit could not be recorded');
    }
    return operation;
  }

  private async executeDurableNativeControlOperation(input: NativeControlOperationInput): Promise<unknown> {
    let bridgeAttempt = 0;
    while (true) {
      try {
        return await this.executeRuntimeBridgeActionForBinding(
          input.actionId,
          input.body,
          input.runtimeBindingId
        );
      } catch (error) {
        if (!isRetryableRuntimeBridgeFailure(error) || bridgeAttempt >= DURABLE_OPERATION_BRIDGE_RETRY_LIMIT) {
          throw error;
        }
        bridgeAttempt += 1;
        await waitForDurableOperationBridgeRetry();
      }
    }
  }

  private async recordNativeControlAudit(input: {
    runtimeBindingId: string;
    chatId: string;
    controlId: string;
    bulk: boolean;
    bulkId?: string | undefined;
    operationId?: string | undefined;
    result: unknown;
  }): Promise<void> {
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: input.runtimeBindingId,
          chatId: input.chatId
        }
      },
      select: { id: true }
    }).catch(() => null);
    await new PrismaAuditLogger(this.db).record({
      ...(group?.id ? { groupId: group.id } : {}),
      action: input.bulk ? 'whatsapp.native_control.bulk.target_mutated' : 'whatsapp.native_control.mutated',
      targetJson: {
        runtimeBindingId: input.runtimeBindingId,
        chatId: input.chatId,
        controlId: input.controlId,
        ...(input.bulkId ? { bulkId: input.bulkId } : {}),
        ...(input.operationId ? { operationId: input.operationId } : {})
      },
      metadataJson: summarizeNativeControlResult(input.result)
    });
  }

  private async recordNativeControlFailureAudit(input: {
    runtimeBindingId: string;
    chatId: string;
    controlId: string;
    bulk: boolean;
    bulkId?: string | undefined;
    operationId?: string | undefined;
    error: unknown;
  }): Promise<void> {
    try {
      const group = await this.db.groupRegistry.findUnique({
        where: {
          runtimeBindingId_chatId: {
            runtimeBindingId: input.runtimeBindingId,
            chatId: input.chatId
          }
        },
        select: { id: true }
      }).catch(() => null);
      await new PrismaAuditLogger(this.db).record({
        ...(group?.id ? { groupId: group.id } : {}),
        action: input.bulk ? 'whatsapp.native_control.bulk.target_failed' : 'whatsapp.native_control.failed',
        targetJson: {
          runtimeBindingId: input.runtimeBindingId,
          chatId: input.chatId,
          controlId: input.controlId,
          ...(input.bulkId ? { bulkId: input.bulkId } : {}),
          ...(input.operationId ? { operationId: input.operationId } : {})
        },
        metadataJson: summarizeNativeControlFailure(input.error)
      });
    } catch (auditError) {
      logger.warn({
        runtimeBindingId: input.runtimeBindingId,
        controlId: input.controlId,
        auditError: summarizeNativeControlFailure(auditError)
      }, 'Native WhatsApp control failure audit could not be recorded');
    }
  }

  private async groupBindingOptions(): Promise<GroupBindingOption[]> {
    const bindings = await this.db.runtimeBinding.findMany({
      include: {
        whatsAppSession: { select: { id: true, displayName: true, wid: true } },
        account: { select: { id: true, displayName: true } }
      },
      orderBy: [{ updatedAt: 'desc' }, { id: 'asc' }]
    });
    const rows = bindings.filter((binding) => Boolean(binding.envFile)).map((binding) => {
      const sessionName = binding.whatsAppSession.displayName?.trim() || binding.whatsAppSession.id;
      const accountName = binding.account.displayName?.trim() || binding.account.id;
      const label = binding.displayName?.trim()
        || `${sessionName} / ${accountName}`;
      return {
        runtimeBindingId: binding.id,
        whatsAppSessionId: binding.whatsAppSessionId,
        whatsAppAccountId: binding.whatsAppAccountId,
        ...(binding.envFile ? { envFile: binding.envFile } : {}),
        label,
        whatsAppSessionDisplayName: binding.whatsAppSession.displayName,
        whatsAppAccountDisplayName: binding.account.displayName,
        runtimeBindingDisplayName: binding.displayName
      };
    });
    return rows;
  }

  private async resolveGroupBinding(input: {
    runtimeBindingId?: string | undefined;
  }, existingBindings?: GroupBindingOption[] | undefined): Promise<GroupBindingOption> {
    const bindings = existingBindings ?? await this.groupBindingOptions();
    const matched = input.runtimeBindingId
      ? bindings.find((binding) => binding.runtimeBindingId === input.runtimeBindingId)
      : undefined;
    if (!matched) {
      throw httpError(input.runtimeBindingId ? 404 : 400, input.runtimeBindingId ? `Unknown bot: ${input.runtimeBindingId}` : 'Select a bot before using WhatsApp group operations.');
    }
    return matched;
  }

  private async executeRuntimeBridgeActionForBinding(
    actionId: string,
    body: unknown,
    runtimeBindingId: string,
    options: { requireWhatsappReady?: boolean | undefined } = {}
  ): Promise<unknown> {
    const binding = await this.resolveRuntimeContext({ runtimeBindingId });
    if (!binding.envFile) {
      throw httpError(409, `Bot ${runtimeBindingId} does not have a runtime env file.`);
    }
    return this.executeRuntimeBridgeAction(actionId, body, binding.envFile, options);
  }

  private async executeRuntimeBridgeAction(
    actionId: string,
    body: unknown,
    envFile?: string | undefined,
    options: { requireWhatsappReady?: boolean | undefined } = {}
  ): Promise<unknown> {
    const target = this.runtimeBridgeActionTarget(envFile);
    const status = await this.assertRuntimeBridgeTarget(target);
    if (options.requireWhatsappReady && (!status.whatsappReady || status.state !== 'ready')) {
      throw httpError(409, 'The selected bot runtime is not WhatsApp-ready. Start or reconnect it before replaying the calendar hint.');
    }
    const url = new URL(`/internal/admin/actions/${encodeURIComponent(actionId)}`, target.appBaseUrl);
    const headers: Record<string, string> = {
      'content-type': 'application/json'
    };
    const token = target.token?.trim();
    if (token) {
      headers['x-wa-bot-admin-token'] = token;
    }

    const timeoutMs = actionId === 'group.liveDetail'
      ? RUNTIME_BRIDGE_LIVE_DETAIL_ACTION_TIMEOUT_MS
      : undefined;
    const controller = timeoutMs === undefined ? undefined : new AbortController();
    let timedOut = false;
    const timeout = timeoutMs === undefined
      ? undefined
      : setTimeout(() => {
          timedOut = true;
          controller?.abort();
        }, timeoutMs);
    if (timeout && typeof timeout === 'object' && typeof timeout.unref === 'function') {
      timeout.unref();
    }
    try {
      let response: Response;
      try {
        response = await fetch(url, {
          method: 'POST',
          headers,
          body: JSON.stringify(body ?? {}),
          ...(controller ? { signal: controller.signal } : {})
        });
      } catch (error) {
        if (timedOut && timeoutMs !== undefined) {
          throw new RuntimeBridgeTimeoutError(
            target.appBaseUrl,
            timeoutMs,
            `action ${actionId}`
          );
        }
        const detail = error instanceof Error ? error.message : String(error);
        throw httpError(
          502,
          `Unable to reach bot runtime bridge at ${target.appBaseUrl}: ${detail}. Start or restart the selected account and try again.`
        );
      }

      let payload: {
        ok?: boolean;
        result?: unknown;
        error?: string;
        message?: string;
      } | null;
      try {
        payload = await response.json() as typeof payload;
      } catch (error) {
        if (timedOut && timeoutMs !== undefined) {
          throw new RuntimeBridgeTimeoutError(
            target.appBaseUrl,
            timeoutMs,
            `action ${actionId}`
          );
        }
        payload = null;
      }
      if (!response.ok) {
        throw httpError(response.status, runtimeBridgeErrorMessage(payload) ?? `Bot runtime bridge returned HTTP ${response.status}.`);
      }
      return payload?.result;
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }

  private async assertRuntimeBridgeTarget(target: RuntimeBridgeActionTarget): Promise<BotRuntimeConnectionStatus> {
    try {
      return await fetchRuntimeBridgeStatus(target);
    } catch (error) {
      if (error instanceof RuntimeBridgeClientError) {
        throw httpError(error.statusCode, error.message);
      }
      throw httpError(502, error instanceof Error ? error.message : String(error));
    }
  }

  async permissionsView(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      filter: z.string().optional(),
      scopeId: z.string().trim().min(1).optional()
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      if (parsed.scopeId) throw httpError(503, 'Membership and permission data are unavailable.');
      return { roles: [], assignments: [], overrides: [], database };
    }
    const permissions = this.permissionManagerForRuntime(context);
    const parsedFilter = parsed.filter ? { kind: 'query' as const, value: parsed.filter } : undefined;
    const [roles, assignments, overrides] = await Promise.all([
      permissions.listRoles(),
      permissions.listAssignments(parsedFilter),
      permissions.listOverrides(parsedFilter)
    ]);
    const scopeAccess = parsed.scopeId ? await scopePermissionInventory(this.db, {
      scopeId: parsed.scopeId,
      whatsAppAccountId: context.whatsAppAccountId,
      runtimeBindingId: context.runtimeBindingId
    }) : undefined;
    return { roles, assignments, overrides, ...(scopeAccess ? { scopeAccess } : {}) };
  }

  private async setAccountScopedRole(input: { wid: string; scopeId: string; roleName?: string | undefined }, permissions: PermissionManager) {
    const assignments = (await permissions.listAssignments({ kind: 'identity', value: input.wid }))
      .filter((assignment) => assignment.scopeId === input.scopeId);
    for (const assignment of assignments) {
      await permissions.revokeRole({
        actorWid: this.operatorConsoleActorWid,
        targetWid: input.wid,
        roleName: assignment.roleName,
        scopeId: input.scopeId
      });
    }
    const nextRoleName = input.roleName?.trim();
    if (nextRoleName && nextRoleName !== 'none') {
      await permissions.grantRole({
        actorWid: this.operatorConsoleActorWid,
        targetWid: input.wid,
        roleName: nextRoleName,
        scopeId: input.scopeId
      });
    }
    return {
      ok: true,
      targetWid: input.wid,
      scopeId: input.scopeId,
      roleName: nextRoleName && nextRoleName !== 'none' ? nextRoleName : undefined,
      revoked: assignments.length
    };
  }

  async auditRecent(input: { action?: string | undefined; limit?: number | undefined }) {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.audit.listRecentAuditEvents({
      ...(input.action ? { action: input.action } : {}),
      limit: boundedLimit(input.limit, 50, 200)
    });
  }

  async outbox(input: { runtimeBindingId?: string | undefined; status?: OutboxStatus | undefined; limit?: number | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.opsForRuntime(context).listOutbox({
      ...(input.status ? { status: input.status } : {}),
      limit: boundedLimit(input.limit, 50, 200)
    });
  }

  async botSettings() {
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    return this.db.botSetting.findMany({ orderBy: [{ key: 'asc' }] });
  }

  async languagePacks(input: unknown = {}) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    const packs = await this.db.languagePackInstallation.findMany({
      where: { whatsAppAccountId: context.whatsAppAccountId },
      orderBy: [{ scopeKind: 'asc' }, { scopeId: 'asc' }, { locale: 'asc' }, { packId: 'asc' }]
    });
    return packs.map(pack => ({ ...pack,
      sourceBaselineKnown: pack.sourceCatalogsJson != null,
      refreshConflictCount: Array.isArray(pack.refreshConflictsJson) ? pack.refreshConflictsJson.length : 0
    }));
  }

  async languagePackControlPanel(input: unknown = {}) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const [installedPacks, sourcePacks] = await Promise.all([
      this.languagePacks(input),
      this.languagePackSources(input)
    ]);
    const database = await this.databaseStatus();
    const preferences = database.ok
      ? await this.db.localePreference.findMany({
          where: { whatsAppAccountId: context.whatsAppAccountId },
          orderBy: [{ subjectKind: 'asc' }, { subjectId: 'asc' }]
        })
      : [];
    const i18n = new I18nService();
    const installedLocales = uniqueStrings([
      i18n.getDefaultLocale(),
      ...installedPacks.filter((pack) => pack.enabled).map((pack) => pack.locale)
    ]);
    return {
      defaultLocale: i18n.getDefaultLocale(),
      installedLocales,
      installedPacks,
      sourcePacks,
      preferences
    };
  }

  async languagePackSources(input: unknown = {}) {
    const root = this.languagePacksRoot();
    let entries: Dirent[];
    try {
      entries = await readdir(root, { withFileTypes: true });
    } catch (error) {
      if (isNodeError(error) && error.code === 'ENOENT') {
        return [];
      }
      throw error;
    }

    const database = await this.databaseStatus();
    const installedPacks = database.ok ? await this.languagePacks(input) : [];
    const directories = entries
      .filter((entry) => entry.isDirectory())
      .sort((left, right) => left.name.localeCompare(right.name));

    return Promise.all(directories.map(async (entry) => {
      const sourcePath = path.join(root, entry.name);
      const relativePath = path.relative(this.repoRoot, sourcePath);
      try {
        const definition = await readLanguagePackDirectory(sourcePath);
        const installedScopes = installedPacks
          .filter((pack) =>
            pack.packId === definition.manifest.packId &&
            pack.version === definition.manifest.version &&
            pack.locale === definition.manifest.locale
          )
          .map((pack) => ({
            kind: pack.scopeKind,
            subjectId: pack.scopeId,
            enabled: pack.enabled
          }));
        return {
          valid: true,
          sourcePath,
          relativePath,
          directoryName: entry.name,
          ...definition.manifest,
          namespaces: definition.manifest.namespaces,
          installedCount: installedScopes.length,
          installedScopes
        };
      } catch (error) {
        return {
          valid: false,
          sourcePath,
          relativePath,
          directoryName: entry.name,
          installedCount: 0,
          installedScopes: [],
          error: error instanceof Error ? error.message : String(error)
        };
      }
    }));
  }

  async generateLanguagePackForOperator(input: LanguageGenerateInput) {
    const context = await this.resolveRuntimeContext(input);
    const locale = normalizeLocale(input.locale);
    const outDir = this.resolveLanguagePackOutputPath(locale, input.outDir);
    const result = await generateLanguagePack({
      outDir,
      sourceCatalogs: collectDefaultLanguageCatalogs(),
      locale,
      packId: input.packId,
      version: input.version,
      displayName: input.displayName,
      fallbackLocale: input.fallbackLocale,
      placeholderMode: input.placeholderMode as LanguagePackPlaceholderMode | undefined,
      obsoleteKeyStrategy: input.obsoleteKeyStrategy as ObsoleteKeyStrategy | undefined,
      translation: await this.languagePackTranslationOptions(input),
      write: input.check !== true
    });

    let installed: Awaited<ReturnType<I18nService['installFromDirectory']>> | undefined;
    if (input.install === true && input.check !== true) {
      installed = await new I18nService({
        db: this.db,
        whatsAppAccountId: context.whatsAppAccountId
      }).installFromDirectory(outDir, languageScope(input.scope));
    }

    return languageGenerationResponse(result, outDir, input.check === true, installed);
  }

  async chatSearch(input: ChatArchiveBrowseInput) {
    const context = await this.resolveRuntimeContext(input);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    if (!input.query?.trim()) {
      return [];
    }
    return this.chatArchiveForRuntime(context).search({
      query: input.query,
      ...(input.chatId ? { chatIds: [input.chatId] } : {}),
      ...(input.authorWid ? { authorWid: input.authorWid } : {}),
      ...(input.since ? { since: parseIsoDate(input.since, 'since') } : {}),
      ...(input.until ? { until: parseIsoDate(input.until, 'until') } : {}),
      limit: boundedLimit(input.limit, 20, 100)
    });
  }

  async chatArchiveBrowse(input: unknown = {}) {
    const parsed = chatArchiveBrowseInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { policy: null, chats: [], historyCandidates: [], results: [], database };
    }
    const selectedConfig = this.configForRuntime(context);
    const archive = this.chatArchiveForRuntime(context);
    const [policy, chats, historyCandidates, results] = await Promise.all([
      this.runtimeConfigForRuntime(context).chatArchivePolicy(selectedConfig),
      archive.listChats(),
      this.archiveHistoryCandidatesForRuntime(context),
      parsed.query?.trim() ? this.chatSearch(parsed) : Promise.resolve([])
    ]);
    return { policy, chats, historyCandidates, results, database };
  }

  async chatArchiveMessages(input: unknown = {}) {
    const parsed: ChatArchiveMessagesInput = chatArchiveMessagesInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      throw httpError(503, 'Chat archive storage is unavailable.');
    }
    return this.chatArchiveForRuntime(context).listMessagePage({
      bodyPreviewCharacters: 420,
      ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
      ...(parsed.query ? { query: parsed.query } : {}),
      ...(parsed.authorWid ? { authorWid: parsed.authorWid } : {}),
      ...(parsed.since ? { since: parseIsoDate(parsed.since, 'since') } : {}),
      ...(parsed.until ? { until: parseIsoDate(parsed.until, 'until') } : {}),
      ...(parsed.pageSize ? { pageSize: parsed.pageSize } : {}),
      ...(parsed.cursor ? { cursor: parsed.cursor } : {})
    });
  }

  async chatArchiveMessageDetail(input: unknown = {}) {
    const parsed: ChatArchiveMessageDetailInput = chatArchiveMessageDetailInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      throw httpError(503, 'Chat archive storage is unavailable.');
    }
    const message = await this.chatArchiveForRuntime(context).getMessageDetail({
      chatId: parsed.chatId,
      searchDocumentId: parsed.searchDocumentId
    });
    if (!message) {
      throw httpError(404, 'Archived message was not found.');
    }
    return message;
  }

  async chatArchiveExport(input: unknown) {
    const parsed: ChatArchiveExportInput = chatArchiveExportInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const format = parseArchiveFormat(parsed.format);
    const exporter = new ChatArchiveExportService(this.chatArchiveForRuntime(context), this.chatArchiveAccessForRuntime(context));
    const linkedMediaUrlForId = parsed.disposition === 'inline' && format === 'html'
      ? (mediaId: string) => operatorConsoleArchiveMediaUrl(mediaId, context.runtimeBindingId)
      : undefined;
    const document = await exporter.exportChat({
      actorWid: this.operatorConsoleActorWid,
      chatId: parsed.chatId,
      format,
      ...(parsed.since ? { since: parseIsoDate(parsed.since, 'since') } : {}),
      ...(parsed.until ? { until: parseIsoDate(parsed.until, 'until') } : {}),
      ...(parsed.maxMessages ? { maxMessages: parsed.maxMessages } : {}),
      ...(parsed.overflowStrategy ? { overflowStrategy: parsed.overflowStrategy } : {}),
      ...(linkedMediaUrlForId ? { linkedMediaUrlForId } : {}),
      skipAuthorization: true
    });
    return {
      ...document,
      disposition: parsed.disposition === 'inline' && format === 'html' ? 'inline' : 'attachment'
    };
  }

  async deleteChatArchive(input: unknown) {
    const parsed: ChatArchiveDeleteInput = chatArchiveDeleteInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const result = chatArchiveDeleteResultSchema.parse(
      await this.executeRuntimeBridgeActionForBinding(
        'chatArchive.delete',
        { chatId: parsed.chatId },
        context.runtimeBindingId
      )
    );
    if (result.deletedMessages === 0 && !result.deletedChat) {
      throw httpError(404, `Unknown archived chat: ${parsed.chatId}`);
    }
    await this.auditOperatorConsoleAction('chat.archive.delete', {
      runtimeBindingId: context.runtimeBindingId,
      chatId: parsed.chatId,
      deletedMessages: result.deletedMessages,
      deletedMedia: result.deletedMedia
    });
    return result;
  }

  async chatArchiveMediaDownload(input: unknown) {
    const parsed: ChatArchiveMediaParams = chatArchiveMediaParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const download = await this.chatArchiveForRuntime(context).getMediaDownload(parsed.mediaId);
    if (!download) {
      throw httpError(404, 'Archived media is not available for download.');
    }
    const mimeType = normalizedArchiveMediaMimeType(download.media.mimeType);
    const canRenderInline = parsed.disposition === 'inline' && isSafeInlineArchiveMediaMimeType(mimeType);
    return {
      filename: safeFilename(download.media.filename || parsed.mediaId),
      mimeType: parsed.disposition === 'inline' && !canRenderInline ? 'application/octet-stream' : mimeType,
      buffer: download.buffer,
      disposition: canRenderInline ? 'inline' : 'attachment'
    };
  }

  async eventsCalendarSubscriptionInfo(input: unknown = {}) {
    const { scopeId, calendarId, runtimeBindingId } = eventCalendarRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    const config = await this.eventsConfigForScope(scopeId, context);
    const calendar = eventsCalendarOrThrow(config, calendarId);
    const token = calendar.subscriptionToken.trim();
    const exportStatus = await this.eventsCalendarExportStatus(context, config, scopeId, calendarId);
    return {
      scopeId,
      calendarId,
      label: calendar.label,
      enabled: calendar.enabled,
      tokenConfigured: Boolean(token),
      subscriptionToken: token,
      url: token ? this.eventsCalendarSubscriptionUrl(scopeId, calendarId, runtimeBindingId, token) : '',
      exportStatus,
      publication: this.eventsCalendarPublicationState(scopeId, calendar, publicationStateFromStored(exportStatus.publicationStatus))
    };
  }

  async publishEventsCalendar(input: unknown = {}) {
    const { scopeId, calendarId, runtimeBindingId } = eventCalendarRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    const config = await this.eventsConfigForScope(scopeId, context);
    const calendar = eventsCalendarOrThrow(config, calendarId);
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      assertScopeEventCalendarOwnershipResolved(eventsDatabase(registry), scopeId);
    } finally {
      registry.closeAll();
    }
    const outcome = await this.publishEventsCalendarForRuntime(context, scopeId, calendarId);
    if (!outcome) {
      throw httpError(400, 'Calendar publication is not enabled for this calendar.');
    }
    if (!outcome.ok) {
      throw httpError(outcome.attempted ? 502 : 400, outcome.error || 'Calendar publication failed.');
    }
    const exportStatus = await this.eventsCalendarExportStatus(context, config, scopeId, calendarId);
    const publication = this.eventsCalendarPublicationState(
      scopeId,
      calendar,
      publicationStateFromStored(exportStatus.publicationStatus)
    );
    await this.auditOperatorConsoleAction('official.community-events.calendar.published', {
      scopeId,
      calendarId,
      runtimeBindingId,
      feedId: outcome.feedId,
      endpointUrl: publication.endpointUrl,
      subscriptionUrl: publication.subscriptionUrl
    });
    const token = calendar.subscriptionToken.trim();
    return {
      scopeId,
      calendarId,
      label: calendar.label,
      enabled: calendar.enabled,
      tokenConfigured: Boolean(token),
      subscriptionToken: token,
      url: token ? this.eventsCalendarSubscriptionUrl(scopeId, calendarId, runtimeBindingId, token) : '',
      exportStatus,
      publication
    };
  }

  private async publishEventsCalendarForRuntime(
    context: SelectedRuntimeContext,
    scopeId: string,
    calendarId: string
  ): Promise<CalendarPublicationOutcome | undefined> {
    return await this.executeRuntimeBridgeActionForBinding(
      'official.community-events.publishCalendar',
      { scopeId, calendarId },
      context.runtimeBindingId
    ) as CalendarPublicationOutcome | undefined;
  }

  async rotateEventsCalendarSubscriptionToken(input: unknown = {}) {
    const { scopeId, calendarId, runtimeBindingId } = eventCalendarRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    const manager = await this.pluginStore.createPluginManager(context);
    const current = parseEventsConfig((await manager.resolveConfig(EVENTS_PLUGIN_ID, scopeId)).config);
    const calendar = eventsCalendarOrThrow(current, calendarId);
    const token = randomBytes(32).toString('base64url');
    await manager.configure(EVENTS_PLUGIN_ID, scopeId, eventsConfigWithUpdatedCalendar(current, calendarId, (candidate) => ({
      ...candidate,
      subscriptionToken: token
    })));
    await this.auditOperatorConsoleAction('official.community-events.calendar.token.rotated', { scopeId, calendarId, runtimeBindingId });
    return {
      scopeId,
      calendarId,
      label: calendar.label,
      enabled: calendar.enabled,
      tokenConfigured: true,
      subscriptionToken: token,
      url: this.eventsCalendarSubscriptionUrl(scopeId, calendarId, runtimeBindingId, token)
    };
  }

  async officialEventsProfileOptions(input: unknown = {}) {
    const { scopeId, runtimeBindingId } = eventProfileOptionsRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    await this.assertScopeForRuntime(context, scopeId);
    const i18n = new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId });
    await i18n.loadInstalledLanguagePacks();
    const locale = await i18n.resolveScopeLocale(scopeId);
    const communityGroup = await this.eventsCommunityGroupForScope(context, scopeId);
    const config = await this.eventsConfigForScope(scopeId, context);
    const questionKeyRenameRecovery = this.inspectOfficialEventQuestionKeyRenames(context, scopeId, config);
    const [announcementGroup, childGroupOptions] = await Promise.all([
      this.eventsAnnouncementGroupForCommunity(context, communityGroup),
      this.eventsCommunityChildGroupOptions(context, communityGroup)
    ]);
    const warnings = [
      !communityGroup ? 'No scoped community group is registered for this scope.' : '',
      communityGroup && childGroupOptions.length === 0 ? 'No child groups were found under the scoped community.' : '',
      ...questionKeyRenameRecovery.warnings
    ].filter(Boolean);
    return {
      scopeId,
      runtimeBindingId,
      communityGroup,
      locale: locale.locale,
      announcementGroup,
      childGroupOptions,
      calendarOptions: config.calendars.map((calendar) => ({
        value: calendar.id,
        label: calendar.label && calendar.label !== calendar.id ? `${calendar.label} / ${calendar.id}` : calendar.id,
        calendarId: calendar.id,
        enabled: calendar.enabled,
        directory: calendar.directory,
        tokenConfigured: Boolean(calendar.subscriptionToken.trim())
      })),
      warnings
    };
  }

  async renameOfficialEventProfileQuestion(input: unknown = {}) {
    const parsed = eventQuestionRenameInputSchema.parse(input ?? {});
    if (parsed.oldKey === parsed.newKey) {
      throw httpError(400, 'The new question key must differ from the current key.');
    }
    const context = await this.resolveRuntimeContext({ runtimeBindingId: parsed.runtimeBindingId });
    await this.assertScopeForRuntime(context, parsed.scopeId);
    const instance = await this.db.pluginInstance.findUnique({
      where: { pluginId_scopeId: { pluginId: EVENTS_PLUGIN_ID, scopeId: parsed.scopeId } },
      select: { id: true, configJson: true, updatedAt: true }
    });
    if (!instance) {
      throw httpError(404, 'Configure the events plugin directly on this scope before renaming a question key.');
    }

    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    const eventDb = eventsDatabase(registry);
    let currentConfig = parseEventsConfig(instance.configJson);
    let renamedProfile: ReturnType<typeof parseEventsConfig>['eventProfiles'][number] | undefined;
    let nextConfig: ReturnType<typeof parseEventsConfig> | undefined;
    let operationId: string | undefined;
    let migratedEvents = 0;
    let recoveredCommittedMutation = false;
    try {
      const pending = listPendingEventQuestionKeyRenames(eventDb, { scopeId: parsed.scopeId });
      const now = new Date();
      for (const rename of pending) {
        if (new Date(rename.leaseExpiresAt).getTime() > now.getTime()) {
          throw httpError(
            409,
            `Question-key rename ${rename.operationId} is still in progress for event profile ${rename.profileId}.`
          );
        }
        const authority = eventQuestionKeyRenameAuthority(currentConfig, rename);
        const authorityRevision = eventQuestionKeyRenameAuthorityRevision(currentConfig, rename);
        if (!authority || !authorityRevision) {
          throw httpError(
            409,
            `Question-key rename ${rename.operationId} cannot be recovered because the authoritative profile contains both or neither key.`
          );
        }
        settleEventQuestionKeyRename(eventDb, {
          operationId: rename.operationId,
          authority,
          authorityRevision,
          settledAt: now.toISOString()
        });
      }

      const profileIndex = currentConfig.eventProfiles.findIndex((profile) => profile.id === parsed.profileId);
      if (profileIndex < 0) {
        throw httpError(404, `Unknown event profile: ${parsed.profileId}`);
      }
      const currentProfile = currentConfig.eventProfiles[profileIndex]!;
      const expectedProfile = eventProfileSchema.parse(parsed.expectedProfile);
      if (JSON.stringify(expectedProfile) !== JSON.stringify(currentProfile)) {
        throw httpError(409, 'The event profile changed while the question rename was being prepared. Refresh and try again.');
      }
      if (!currentProfile.questions.some((question) => question.key === parsed.oldKey)) {
        throw httpError(404, `Unknown event question key: ${parsed.oldKey}`);
      }
      if (currentProfile.questions.some((question) => question.key === parsed.newKey)) {
        throw httpError(409, `Event question key already exists: ${parsed.newKey}`);
      }

      renamedProfile = eventProfileWithRenamedQuestionKey(currentProfile, parsed.oldKey, parsed.newKey);
      nextConfig = parseEventsConfig({
        ...currentConfig,
        eventProfiles: currentConfig.eventProfiles.map((profile, index) => index === profileIndex ? renamedProfile : profile)
      });
      operationId = `evt-question-rename-${randomUUID()}`;
      const expandedAt = new Date();
      const rename = beginEventQuestionKeyRename(eventDb, {
        operationId,
        scopeId: parsed.scopeId,
        profileId: parsed.profileId,
        oldKey: parsed.oldKey,
        newKey: parsed.newKey,
        oldProfileRevision: eventProfileQuestionSchemaRevision(currentProfile),
        newProfileRevision: eventProfileQuestionSchemaRevision(renamedProfile),
        createdAt: expandedAt.toISOString(),
        leaseExpiresAt: new Date(expandedAt.getTime() + EVENT_QUESTION_KEY_RENAME_LEASE_MS).toISOString()
      });
      migratedEvents = rename.migratedEventCount;
      const casStartedAt = new Date();
      if (!renewEventQuestionKeyRenameLease(eventDb, {
        operationId,
        updatedAt: casStartedAt.toISOString(),
        leaseExpiresAt: new Date(casStartedAt.getTime() + EVENT_QUESTION_KEY_RENAME_LEASE_MS).toISOString()
      })) {
        throw httpError(409, 'The question-key rename lost its mutation lease before the profile could be updated.');
      }
      const configUpdate = await this.db.pluginInstance.updateMany({
        where: { id: instance.id, updatedAt: instance.updatedAt },
        data: { configJson: nextConfig as unknown as Prisma.InputJsonObject }
      });
      if (configUpdate.count !== 1) {
        throw httpError(409, 'The event profile changed during the question rename. The expanded answers will be recovered from the authoritative profile.');
      }
      settleEventQuestionKeyRename(eventDb, {
        operationId,
        authority: 'new',
        authorityRevision: eventProfileQuestionSchemaRevision(renamedProfile)
      });
    } catch (error) {
      if (operationId) {
        try {
          const authoritative = await this.db.pluginInstance.findUnique({
            where: { pluginId_scopeId: { pluginId: EVENTS_PLUGIN_ID, scopeId: parsed.scopeId } },
            select: { configJson: true }
          });
          if (authoritative) {
            currentConfig = parseEventsConfig(authoritative.configJson);
            const pending = listPendingEventQuestionKeyRenames(eventDb, { operationId })[0];
            const authority = pending ? eventQuestionKeyRenameAuthority(currentConfig, pending) : undefined;
            const authorityRevision = pending
              ? eventQuestionKeyRenameAuthorityRevision(currentConfig, pending)
              : undefined;
            if (authority && authorityRevision) {
              settleEventQuestionKeyRename(eventDb, { operationId, authority, authorityRevision });
              const authoritativeProfile = currentConfig.eventProfiles.find((profile) => profile.id === parsed.profileId);
              recoveredCommittedMutation = authority === 'new' && Boolean(
                renamedProfile && authoritativeProfile &&
                JSON.stringify(authoritativeProfile) === JSON.stringify(renamedProfile)
              );
            }
          }
        } catch {
          // Preserve the original failure. The expanded answer state remains readable
          // through either key and startup recovery will converge it later.
        }
      }
      // A lost CAS response is successful only when the re-read profile is the
      // exact requested profile and the answer contraction also completed.
      if (!recoveredCommittedMutation) {
        if (error instanceof EventQuestionKeyRenameConflictError) {
          throw httpError(409, error.message);
        }
        throw error;
      }
    } finally {
      registry.closeAll();
    }

    if (!renamedProfile || !nextConfig) {
      throw new Error('The event question-key rename completed without a materialized profile.');
    }

    await this.auditOperatorConsoleAction('official.community-events.profile.question_key_renamed', {
      runtimeBindingId: parsed.runtimeBindingId,
      scopeId: parsed.scopeId,
      profileId: parsed.profileId,
      oldKey: parsed.oldKey,
      newKey: parsed.newKey,
      operationId,
      migratedEvents
    });
    return {
      ok: true,
      scopeId: parsed.scopeId,
      profileId: parsed.profileId,
      oldKey: parsed.oldKey,
      newKey: parsed.newKey,
      migratedEvents,
      profile: renamedProfile,
      config: nextConfig
    };
  }

  async officialEventsForScope(input: unknown = {}) {
    const { scopeId, runtimeBindingId } = eventScopeRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    await this.assertScopeForRuntime(context, scopeId);
    const config = await this.eventsConfigForScope(scopeId, context);
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      const db = eventsDatabase(registry);
      const warnings: string[] = [];
      let events: StoredEventRecord[] = [];
      let votesByEvent = new Map<string, EventVoteSummarySelection[]>();
      try {
        events = listScopeEvents(db, scopeId);
      } catch (error) {
        if (!isMissingPluginDatabaseTable(error)) {
          throw error;
        }
        warnings.push('Event records are not available until the events plugin database is initialized.');
      }
      if (events.length) {
        try {
          votesByEvent = new Map(events.map((event) => [
            event.id,
            event.attendanceLifecycle?.owner === 'poll_assistant'
              && event.attendanceLifecycle.snapshot
              ? eventAttendanceVotesFromSnapshot(event, event.attendanceLifecycle.snapshot)
              : listVotes(db, event.id)
          ]));
        } catch (error) {
          if (!isMissingPluginDatabaseTable(error)) {
            throw error;
          }
          warnings.push('Event vote counts are not available until the events plugin database is initialized.');
        }
      }
      const rows = events.map((event) => officialEventsScopeEventSummary(
        event,
        votesByEvent.get(event.id) ?? [],
        listEventAnnouncementMessages(db, event.id, { includeDeleted: true })
      ));
      const unresolvedCalendarOwnership = listUnassignedEventCalendarOwnership(db, scopeId);
      if (unresolvedCalendarOwnership.length > 0) {
        warnings.push(
          `${unresolvedCalendarOwnership.length} event(s) require an explicit calendar ownership assignment before this scope can be published.`
        );
      }
      return {
        pluginId: EVENTS_PLUGIN_ID,
        scopeId,
        runtimeBindingId,
        enabled: config.enabled,
        timezone: config.timezone,
        generatedAt: new Date().toISOString(),
        eventCount: rows.length,
        events: rows,
        calendars: config.calendars.map((calendar) => ({
          id: calendar.id,
          label: calendar.label || calendar.id,
          enabled: calendar.enabled
        })),
        warnings
      };
    } finally {
      registry.closeAll();
    }
  }

  async terminateOfficialEvent(input: unknown = {}) {
    const { scopeId, eventId, runtimeBindingId, reason, calendarDisposition, deleteAnnouncementMessages } = eventTerminateInputSchema.parse(input ?? {});
    const result = await this.executeRuntimeBridgeActionForBinding('official.community-events.terminate', {
      scopeId,
      eventId,
      actorWid: this.operatorConsoleActorWid,
      actorLabel: 'Operator Console',
      reason: reason ?? 'manual operator-console termination',
      calendarDisposition,
      deleteAnnouncementMessages
    }, runtimeBindingId);
    await this.auditOperatorConsoleAction('official.community-events.event.terminated', {
      scopeId,
      eventId,
      runtimeBindingId,
      calendarDisposition,
      deleteAnnouncementMessages,
      resultStatus: isRecord(result) ? result.status : undefined,
      announcementMessageDeletion: isRecord(result)
        ? result.announcementMessageDeletion
        : undefined
    });
    return {
      scopeId,
      eventId,
      runtimeBindingId,
      ...(isRecord(result) ? result : { result })
    };
  }

  async retryOfficialEventCancellationCleanup(input: unknown = {}) {
    const parsed = eventCalendarHintReplayOperatorInputSchema.parse(input ?? {});
    const result = await this.executeRuntimeBridgeActionForBinding(
      'official.community-events.retryCancellationCleanup',
      { scopeId: parsed.scopeId, eventId: parsed.eventId },
      parsed.runtimeBindingId,
      { requireWhatsappReady: true }
    );
    await this.auditOperatorConsoleAction('official.community-events.event.cancellation_cleanup_retried', parsed, {
      resultStatus: isRecord(result) ? result.status : undefined
    });
    return { ...parsed, ...(isRecord(result) ? result : { result }) };
  }

  async replayOfficialEventCalendarHint(input: unknown = {}) {
    const parsed = eventCalendarHintReplayOperatorInputSchema.parse(input ?? {});
    let result;
    try {
      result = eventCalendarHintReplayResultSchema.parse(
        await this.executeRuntimeBridgeActionForBinding(
          'official.community-events.calendarHintReplay',
          { scopeId: parsed.scopeId, eventId: parsed.eventId },
          parsed.runtimeBindingId,
          { requireWhatsappReady: true }
        )
      );
    } catch (error) {
      await this.auditOperatorConsoleAction(
        'official.community-events.event.calendar_hint_replayed',
        parsed,
        {
          scopeId: parsed.scopeId,
          eventId: parsed.eventId,
          runtimeBindingId: parsed.runtimeBindingId,
          resultStatus: 'bridge_failed',
          error: error instanceof Error ? error.message : String(error)
        }
      );
      throw error;
    }

    await this.auditOperatorConsoleAction(
      'official.community-events.event.calendar_hint_replayed',
      parsed,
      {
        scopeId: parsed.scopeId,
        eventId: parsed.eventId,
        runtimeBindingId: parsed.runtimeBindingId,
        resultStatus: result.status,
        ...('profileId' in result ? { profileId: result.profileId } : {}),
        ...('announcementGroupWid' in result ? { announcementGroupWid: result.announcementGroupWid } : {}),
        ...('trigger' in result ? { trigger: result.trigger } : {}),
        ...('deliveryKey' in result ? { deliveryKey: result.deliveryKey } : {}),
        ...('reason' in result ? { reason: result.reason } : {})
      }
    );
    if (result.status === 'not_found') {
      throw httpError(404, result.reason);
    }
    if (result.status === 'rejected') {
      throw httpError(409, result.reason);
    }
    return {
      ok: result.status === 'sent' || result.status === 'already_sent',
      runtimeBindingId: parsed.runtimeBindingId,
      ...result
    };
  }

  async setOfficialEventCalendarDisposition(input: unknown = {}) {
    const { scopeId, eventId, runtimeBindingId, calendarDisposition, reason } = eventCalendarDispositionInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    const config = await this.eventsConfigForScope(scopeId, context);
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    let changed = false;
    let calendarId = '';
    let publication: CalendarPublicationOutcome | undefined;
    try {
      const db = eventsDatabase(registry);
      const event = getEvent(db, eventId);
      if (!event || event.scopeId !== scopeId) {
        throw httpError(404, `Unknown event: ${eventId}`);
      }
      if (event.eventStatus !== 'cancelled') {
        throw httpError(400, 'Only cancelled events can switch between hidden and cancelled calendar entries.');
      }
      try {
        calendarId = resolvedEventCalendarId(event) ?? '';
      } catch (error) {
        throw httpError(409, error instanceof Error ? error.message : String(error));
      }
      if (!calendarId) {
        throw httpError(400, 'This event is intentionally not assigned to a calendar.');
      }
      eventsCalendarOrThrow(config, calendarId);
      assertScopeEventCalendarOwnershipResolved(db, scopeId);
      const updatedAt = new Date().toISOString();
      if (event.calendarStatus !== calendarDisposition) {
        updateEventCalendarStatus(db, { eventId, calendarStatus: calendarDisposition, updatedAt });
        changed = true;
      }
      publication = await this.publishEventsCalendarForRuntime(context, scopeId, calendarId);
    } finally {
      registry.closeAll();
    }
    await this.auditOperatorConsoleAction('official.community-events.event.calendar_disposition_changed', {
      scopeId,
      eventId,
      runtimeBindingId,
      calendarId,
      calendarDisposition,
      changed,
      reason,
      publication
    });
    return {
      scopeId,
      eventId,
      runtimeBindingId,
      calendarId,
      calendarDisposition,
      changed,
      ...(publication ? { publication } : {})
    };
  }

  async assignOfficialEventCalendarOwnership(input: unknown = {}) {
    const parsed = eventCalendarOwnershipInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId: parsed.runtimeBindingId });
    const config = await this.eventsConfigForScope(parsed.scopeId, context);
    const selectedConfig = this.configForRuntime(context);
    const requestedCalendarId = parsed.calendarId?.trim() || null;
    if (requestedCalendarId) {
      eventsCalendarOrThrow(config, requestedCalendarId);
    }
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    let changed = false;
    let unresolvedCount = 0;
    const publications: Array<{
      calendarId: string;
      publication?: CalendarPublicationOutcome | undefined;
      error?: string | undefined;
    }> = [];
    try {
      const db = eventsDatabase(registry);
      const event = getEvent(db, parsed.eventId);
      if (!event || event.scopeId !== parsed.scopeId) {
        throw httpError(404, `Unknown event: ${parsed.eventId}`);
      }
      if (event.calendarOwnershipStatus === 'unresolved') {
        changed = assignUnassignedEventCalendarOwnership(db, {
          eventId: event.id,
          scopeId: event.scopeId,
          profileId: event.profileId,
          calendarId: requestedCalendarId,
          source: 'operator-console-explicit-calendar-ownership'
        });
        if (!changed) {
          const current = getEvent(db, event.id);
          const currentCalendarId = current ? resolvedEventCalendarId(current) ?? null : undefined;
          if (currentCalendarId !== requestedCalendarId) {
            throw httpError(409, 'Event calendar ownership changed concurrently. Refresh and try again.');
          }
        }
      } else {
        const currentCalendarId = resolvedEventCalendarId(event) ?? null;
        if (currentCalendarId !== requestedCalendarId) {
          throw httpError(409, 'Event calendar ownership is already resolved and immutable.');
        }
      }

      unresolvedCount = listUnassignedEventCalendarOwnership(db, parsed.scopeId).length;
      if (unresolvedCount === 0) {
        for (const calendar of config.calendars.filter((candidate) => candidate.enabled)) {
          try {
            const publication = await this.publishEventsCalendarForRuntime(context, parsed.scopeId, calendar.id);
            publications.push({
              calendarId: calendar.id,
              ...(publication ? { publication } : {})
            });
          } catch (error) {
            publications.push({
              calendarId: calendar.id,
              error: error instanceof Error ? error.message : String(error)
            });
          }
        }
      }
    } finally {
      registry.closeAll();
    }
    await this.auditOperatorConsoleAction('official.community-events.event.calendar_ownership_assigned', {
      scopeId: parsed.scopeId,
      eventId: parsed.eventId,
      runtimeBindingId: parsed.runtimeBindingId,
      calendarId: requestedCalendarId,
      changed,
      unresolvedCount,
      publications
    });
    const publicationFailures = publications.filter((entry) =>
      Boolean(entry.error) || entry.publication?.ok === false
    );
    return {
      ok: publicationFailures.length === 0,
      scopeId: parsed.scopeId,
      eventId: parsed.eventId,
      runtimeBindingId: parsed.runtimeBindingId,
      calendarId: requestedCalendarId,
      changed,
      unresolvedCount,
      publicationFailures: publicationFailures.length,
      publications
    };
  }

  async officialEventsAdoptionOptions(input: unknown = {}) {
    const { scopeId, profileId, runtimeBindingId } = eventAdoptionRuntimeParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    await this.assertScopeForRuntime(context, scopeId);
    const config = await this.eventsConfigForScope(scopeId, context);
    const profile = eventsProfileOrThrow(config, profileId);
    const communityGroup = await this.eventsCommunityGroupForScope(context, scopeId);
    const announcementGroup = profile.announcementGroupWid
      ? await this.eventsGroupOptionForChatId(context, profile.announcementGroupWid, 'Announcement group override')
      : await this.eventsAnnouncementGroupForCommunity(context, communityGroup);
    const [pollOptions, groupOptions] = await Promise.all([
      this.eventsAdoptionPollOptions(context, announcementGroup),
      this.eventsAdoptionGroupOptions(context, communityGroup, announcementGroup)
    ]);
    const reconciliation = this.eventsAdoptionReconciliationEvents(context, scopeId, profileId);
    const annotatedGroupOptions = groupOptions.map((option) => {
      const eventId = reconciliation.eventIdBySubgroupChatId.get(option.value.trim().toLowerCase());
      return eventId ? { ...option, eventId } : option;
    });
    const warnings = [
      !communityGroup ? 'No scoped community group is registered for this scope.' : '',
      !announcementGroup ? 'No announcement group is registered for this scope.' : '',
      announcementGroup && pollOptions.length === 0 ? 'No archived poll messages were found in the announcement group.' : '',
      communityGroup && groupOptions.length === 0 ? 'No child event groups were found under the scoped community.' : '',
      ...reconciliation.warnings
    ].filter(Boolean);
    return {
      scopeId,
      profileId,
      runtimeBindingId,
      communityGroup,
      announcementGroup,
      pollOptions,
      groupOptions: annotatedGroupOptions,
      warnings
    };
  }

  async adoptOfficialEvent(input: unknown = {}) {
    const parsed = eventAdoptionInputSchema.parse(input ?? {});
    const { runtimeBindingId, ...runtimeBody } = parsed;
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    const result = await this.executeRuntimeBridgeActionForBinding('official.community-events.adopt', {
      ...runtimeBody,
      actorIdentityId
    }, runtimeBindingId);
    const reconciliationAuditTarget = parsed.eventId ? { eventId: parsed.eventId } : {};
    await this.auditOperatorConsoleAction('official.community-events.adopted', {
      runtimeBindingId,
      scopeId: parsed.scopeId,
      mode: parsed.mode,
      profileId: parsed.profileId,
      ...reconciliationAuditTarget,
      pollWaMsgId: parsed.pollWaMsgId,
      subgroupChatId: parsed.subgroupChatId
    }, reconciliationAuditTarget);
    return result;
  }

  async eventsCalendarSubscriptionDocument(params: unknown = {}, query: unknown = {}) {
    const { scopeId, calendarId, runtimeBindingId } = eventCalendarFeedParamsSchema.parse(params ?? {});
    const { token } = eventCalendarSubscriptionQuerySchema.parse(query ?? {});
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    const config = await this.eventsConfigForScope(scopeId, context);
    const calendar = eventsCalendarOrThrow(config, calendarId);
    if (!calendar.enabled) {
      throw httpError(404, 'Calendar subscription is disabled for this calendar.');
    }
    const expected = calendar.subscriptionToken.trim();
    if (!expected || !constantTimeEqual(expected, token)) {
      throw httpError(403, 'Invalid calendar subscription token.');
    }
    const body = await this.renderEventsCalendarDocument(context, config, scopeId, calendarId);
    return {
      filename: `${safeFilename(scopeId)}-${safeFilename(calendarId)}.ics`,
      mimeType: 'text/calendar; charset=utf-8',
      body
    };
  }

  async chatArchivePolicy(input: unknown = {}) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    return {
      restartRequirement: 'no restart',
      policy: await this.runtimeConfigForRuntime(context).chatArchivePolicy(this.configForRuntime(context))
    };
  }

  async sendGroupHistoryPreparationState(input: unknown = {}) {
    const parsed = sendGroupHistoryScopeContextSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return {
        pluginId: SEND_GROUP_HISTORY_PLUGIN_ID,
        scopeId: parsed.scopeId,
        enabled: false,
        ensureArchivePolicy: true,
        archivePolicy: { active: false, source: 'database-unavailable' },
        maxDocumentBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
        groups: [],
        warnings: ['Archive database is unavailable.'],
        database
      };
    }

    const manager = await this.pluginStore.createPluginManager(context);
    const config = parseSendGroupHistoryConfig(
      (await manager.resolveConfig(SEND_GROUP_HISTORY_PLUGIN_ID, parsed.scopeId)).config
    );
    const runtimeConfig = this.runtimeConfigForRuntime(context);
    const policy = await runtimeConfig.chatArchivePolicy(this.configForRuntime(context));
    const lineageScopeIds = await this.scopeLineageIds(context, parsed.scopeId);
    const targetScopeIds = await this.scopeDescendantIds(context, parsed.scopeId);
    const policyStatus = archivePolicyStatus(policy, lineageScopeIds);
    const groups = await this.sendGroupHistoryGroups(context, targetScopeIds);
    const archive = this.chatArchiveForRuntime(context);
    const archiveSummaries = new Map((await archive.listChats({
      chatIds: groups.map((group) => group.chatId)
    })).map((summary) => [summary.chatId, summary]));
    const historySince = sendGroupHistorySince(config.historyDays);

    const groupRows = [];
    for (const group of groups) {
      const archiveSummary = archiveSummaries.get(group.chatId);
      const archivedMessageCount = archiveSummary?.archivedMessageCount ?? 0;
      const deliverySummary = archivedMessageCount > 0
        ? await archive.summarizeMessageTypes({
          chatId: group.chatId,
          ...(historySince ? { since: historySince } : {}),
          includeExpired: false
        })
        : {
            messageCount: 0,
            messageTypeCounts: {},
            placeholderMessageTypeCounts: {}
          };
      const deliveryMessageCount = sendableGroupHistoryMessageCount(deliverySummary);

      groupRows.push({
        chatId: group.chatId,
        displayName: group.displayName,
        groupId: group.id,
        scopes: group.scopes.map((link) => ({
          id: link.scope.id,
          name: link.scope.name,
          kind: link.scope.kind
        })),
        inheritedFromCommunity: Boolean(
          group.communityMetadata?.linkedParentChatId &&
          group.communityMetadata.linkedParentChatId !== group.chatId
        ),
        archivedMessageCount,
        deliveryMessageCount,
        deliveryMessageTypeCounts: deliverySummary.messageTypeCounts,
        deliveryPlaceholderMessageTypeCounts: deliverySummary.placeholderMessageTypeCounts,
        firstMessageAt: archiveSummary?.firstMessageAt ?? null,
        lastMessageAt: archiveSummary?.lastMessageAt ?? null,
        empty: deliveryMessageCount === 0
      });
    }

    return {
      pluginId: SEND_GROUP_HISTORY_PLUGIN_ID,
      scopeId: parsed.scopeId,
      enabled: await manager.isEnabled(SEND_GROUP_HISTORY_PLUGIN_ID, parsed.scopeId),
      ensureArchivePolicy: config.ensureArchivePolicy,
      formats: config.formats,
      historyDays: config.historyDays,
      historySince: historySince?.toISOString() ?? null,
      maxDocumentBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      archivePolicy: policyStatus,
      groups: groupRows,
      warnings: archiveHistoryPreparationWarnings(policyStatus.active === true, groupRows),
      database
    };
  }

  async sendGroupHistoryExportPreflight(input: unknown = {}) {
    const parsed = sendGroupHistoryPreflightInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      throw httpError(503, 'Archive database is unavailable.');
    }

    const targetScopeIds = await this.scopeDescendantIds(context, parsed.scopeId);
    const group = (await this.sendGroupHistoryGroups(context, targetScopeIds))
      .find((candidate) => candidate.chatId === parsed.chatId);
    if (!group) {
      throw httpError(404, `Managed group ${parsed.chatId} is not covered by scope ${parsed.scopeId}.`);
    }

    const historySince = sendGroupHistorySince(parsed.historyDays);
    const exporter = new ChatArchiveExportService(
      this.chatArchiveForRuntime(context),
      this.chatArchiveAccessForRuntime(context)
    );
    const results = [];
    for (const format of parsed.formats) {
      try {
        const documentSet = normalizeSendGroupHistoryDocumentSet(
          format,
          await exporter.exportChatSet({
            actorWid: this.operatorConsoleActorWid,
            chatId: parsed.chatId,
            format,
            ...(historySince ? { since: historySince } : {}),
            maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
            overflowStrategy: 'truncate_oldest',
            skipAuthorization: true
          })
        );
        const aggregateBytes = documentSet.documents.reduce((sum, document) => sum + document.buffer.length, 0);
        const largestDocumentBytes = documentSet.documents.reduce(
          (largest, document) => Math.max(largest, document.buffer.length),
          0
        );
        const oversizedDocument = documentSet.documents.find(
          (document) => document.buffer.length > OUTBOUND_DOCUMENT_MAX_BYTES
        );
        if (oversizedDocument) {
          results.push({
            status: 'too_large',
            reason: 'archive-document-too-large',
            phase: 'preflight',
            format: documentSet.format,
            filename: oversizedDocument.filename,
            sizeBytes: largestDocumentBytes,
            aggregateBytes,
            largestDocumentBytes,
            documentCount: documentSet.documents.length,
            maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
            messageCount: documentSet.messageCount
          });
          continue;
        }
        const firstDocument = documentSet.documents[0];
        const coverage = documentSet.coverage ?? firstDocument?.coverage;
        results.push({
          status: 'ready',
          format: documentSet.format,
          filename: documentSet.documents.length === 1 ? firstDocument?.filename ?? null : null,
          sizeBytes: largestDocumentBytes,
          aggregateBytes,
          largestDocumentBytes,
          documentCount: documentSet.documents.length,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
          messageCount: documentSet.messageCount,
          ...(coverage ? { coverage: sendGroupHistoryCoverageResult(coverage) } : {})
        });
      } catch (error) {
        if (isChatArchiveExportTooLargeError(error)) {
          results.push({
            status: 'too_large',
            reason: 'archive-document-too-large',
            phase: 'preflight',
            format: error.format,
            filename: error.filename,
            sizeBytes: error.sizeBytes,
            aggregateBytes: null,
            largestDocumentBytes: error.sizeBytes,
            documentCount: null,
            maxBytes: error.maxBytes,
            messageCount: error.messageCount
          });
          continue;
        }
        results.push({
          status: 'failed',
          phase: 'export',
          format,
          filename: null,
          sizeBytes: null,
          aggregateBytes: null,
          largestDocumentBytes: null,
          documentCount: null,
          maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
          messageCount: null,
          reason: errorMessageText(error)
        });
      }
    }

    return {
      pluginId: SEND_GROUP_HISTORY_PLUGIN_ID,
      scopeId: parsed.scopeId,
      chatId: parsed.chatId,
      displayName: group.displayName,
      historyDays: parsed.historyDays,
      historySince: historySince?.toISOString() ?? null,
      maxDocumentBytes: OUTBOUND_DOCUMENT_MAX_BYTES,
      results
    };
  }

  async ensureSendGroupHistoryPolicy(input: unknown = {}) {
    const parsed = sendGroupHistoryScopeContextSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    await this.assertScopeForRuntime(context, parsed.scopeId);
    const runtimeConfig = this.runtimeConfigForRuntime(context);
    const current = await runtimeConfig.chatArchivePolicy(this.configForRuntime(context));
    const lineageScopeIds = await this.scopeLineageIds(context, parsed.scopeId);
    const currentStatus = archivePolicyStatus(current, lineageScopeIds);

    if (current.archiveAllManagedGroups !== false || currentStatus.active) {
      return {
        changed: false,
        restartRequirement: 'no restart',
        archivePolicy: currentStatus,
        policy: current
      };
    }

    const next: ChatArchivePolicy = {
      ...current,
      scopeIds: uniqueStrings([...(current.scopeIds ?? []), parsed.scopeId].map((scopeId) => scopeId.trim()).filter(Boolean))
    };
    const policy = await runtimeConfig.setChatArchivePolicy(next);
    const archivePolicy = archivePolicyStatus(policy, lineageScopeIds);
    await new PrismaAuditLogger(this.db).record({
      scopeId: parsed.scopeId,
      action: 'send-group-history.policy-ensured',
      targetJson: {
        pluginId: SEND_GROUP_HISTORY_PLUGIN_ID,
        scopeId: parsed.scopeId,
        runtimeBindingId: context.runtimeBindingId
      },
      metadataJson: {
        source: 'operator-console',
        previousScopeIds: current.scopeIds ?? [],
        nextScopeIds: policy.scopeIds ?? []
      }
    });

    return {
      changed: true,
      restartRequirement: 'no restart',
      archivePolicy,
      policy
    };
  }

  private async eventsConfigForScope(scopeId: string, context?: SelectedRuntimeContext | undefined) {
    const manager = await this.pluginStore.createPluginManager(context);
    return parseEventsConfig((await manager.resolveConfig(EVENTS_PLUGIN_ID, scopeId)).config);
  }

  private inspectOfficialEventQuestionKeyRenames(
    context: SelectedRuntimeContext,
    scopeId: string,
    config: ReturnType<typeof parseEventsConfig>,
    now = new Date()
  ): { warnings: string[] } {
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    const warnings: string[] = [];
    try {
      const db = eventsDatabase(registry);
      for (const rename of listPendingEventQuestionKeyRenames(db, { scopeId })) {
        const decision = eventQuestionKeyRenameRecoveryDecision(config, rename, now);
        if (decision.status === 'leased') {
          warnings.push(
            `Event profile ${rename.profileId} question-key rename ${rename.operationId} is still in progress until ${rename.leaseExpiresAt}.`
          );
          continue;
        }
        if (decision.status !== 'settle') {
          warnings.push(
            `Event profile ${rename.profileId} question-key rename ${rename.operationId} requires operator repair: ` +
            `the authoritative profile contains both or neither of ${rename.oldKey} and ${rename.newKey}.`
          );
          continue;
        }
        warnings.push(
          `Event profile ${rename.profileId} question-key rename ${rename.operationId} is awaiting audited runtime recovery ` +
          `using the authoritative ${decision.authority} key.`
        );
      }
      return { warnings };
    } finally {
      registry.closeAll();
    }
  }

  private async renderEventsCalendarDocument(
    context: SelectedRuntimeContext,
    config: ReturnType<typeof parseEventsConfig>,
    scopeId: string,
    calendarId: string
  ): Promise<string> {
    return (await this.renderEventsCalendarDocumentState(context, config, scopeId, calendarId)).body;
  }

  private async renderEventsCalendarDocumentState(
    context: SelectedRuntimeContext,
    config: ReturnType<typeof parseEventsConfig>,
    scopeId: string,
    calendarId: string
  ): Promise<{ body: string; generatedAt: string; eventCount: number }> {
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      const db = eventsDatabase(registry);
      return renderCurrentScopeCalendarDocument({
        db,
        config,
        scopeId,
        calendarId
      });
    } finally {
      registry.closeAll();
    }
  }

  private eventsCalendarSubscriptionUrl(scopeId: string, calendarId: string, runtimeBindingId: string, token: string): string {
    return eventsCalendarSubscriptionUrl({
      operatorConsolePublicOrigin: this.operatorConsolePublicOrigin(),
      runtimeBindingId,
      scopeId,
      calendarId,
      token
    });
  }

  private eventsCalendarPublicationState(
    scopeId: string,
    calendar: ReturnType<typeof parseEventsConfig>['calendars'][number],
    published: Partial<{
      endpointUrl: string;
      feedId: string;
      label: string;
      subscriptionUrl: string;
      calendarUrl: string;
      updatedAt: string;
      error: string;
      lastSuccessAt: string;
      lastErrorAt: string;
    }> = {}
  ) {
    const target = calendarPublicationTarget(scopeId, calendar);
    const endpointUrl = published.endpointUrl ?? target.endpointUrl;
    return {
      enabled: target.enabled,
      configured: Boolean(endpointUrl),
      scopeId: target.scopeId,
      endpointUrl,
      feedId: published.feedId ?? target.feedId,
      label: published.label ?? target.label,
      subscriptionUrl: published.subscriptionUrl ?? '',
      calendarUrl: published.calendarUrl ?? target.calendarUrl,
      updatedAt: published.updatedAt ?? '',
      lastSuccessAt: published.lastSuccessAt ?? '',
      lastErrorAt: published.lastErrorAt ?? '',
      message: target.enabled
        ? endpointUrl
          ? 'Calendar publisher is configured for the selected bot.'
          : 'Configure calendar publication for the selected bot before publishing.'
        : 'Calendar publication is not enabled for this calendar.',
      lastError: published.error ?? null as string | null
    };
  }

  private async eventsCalendarExportStatus(
    context: SelectedRuntimeContext,
    config: ReturnType<typeof parseEventsConfig>,
    scopeId: string,
    calendarId: string
  ): Promise<{
    generatedAt: string;
    generatedEventCount: number;
    icsFileUpdatedAt: string;
    publicationStatus?: StoredCalendarPublicationStatus | undefined;
  }> {
    const selectedConfig = this.configForRuntime(context);
    const registry = createPluginDatabaseRegistry({
      rootDir: selectedConfig.PLUGIN_DATABASE_DIR,
      whatsAppAccountId: context.whatsAppAccountId,
      pluginId: EVENTS_PLUGIN_ID,
      declarations: eventsDatabases
    });
    try {
      const events = calendarEventsOrEmpty(registry, scopeId, calendarId);
      let publicationStatus: StoredCalendarPublicationStatus | undefined;
      try {
        publicationStatus = getCalendarPublicationStatus(eventsDatabase(registry), scopeId, calendarId);
      } catch (error) {
        if (!isMissingPluginDatabaseTable(error)) {
          throw error;
        }
      }
      const fileUpdatedAt = await calendarFileUpdatedAt(selectedConfig, config, scopeId, calendarId);
      return {
        generatedAt: publicationStatus?.generatedAt ?? fileUpdatedAt,
        generatedEventCount: publicationStatus?.generatedEventCount ?? events.length,
        icsFileUpdatedAt: fileUpdatedAt,
        ...(publicationStatus ? { publicationStatus } : {})
      };
    } finally {
      registry.closeAll();
    }
  }

  private operatorConsolePublicOrigin(): string {
    return this.deps.publicOrigin ?? WABP_CONSOLE_CANONICAL_ORIGIN;
  }

  async setChatArchivePolicy(input: unknown) {
    const scopePolicySchema = z.object({
      includePrivateChats: z.boolean().optional(),
      includeBotMessages: z.boolean().optional(),
      includeCommands: z.boolean().optional(),
      communityMemberAccess: z.boolean().optional()
    }).strict();
    const optionalRetentionDays = z.preprocess((value) => (
      value === null || value === '' ? undefined : value
    ), z.number().int().positive().optional());
    const policy = z.object({
      runtimeBindingId: requiredRuntimeBindingIdSchema,
      archiveAllManagedGroups: z.boolean().optional(),
      archivePrivateChats: z.boolean().optional(),
      communityMemberAccess: z.boolean().optional(),
      scopeIds: z.array(z.string().trim().min(1)).optional(),
      scopePolicies: z.record(z.string().trim().min(1), scopePolicySchema).optional(),
      retentionDays: optionalRetentionDays
    }).strict().parse(input);
    const context = await this.resolveRuntimeContext(policy);
    const { runtimeBindingId: _runtimeBindingId, ...nextPolicy } = policy;
    return {
      restartRequirement: 'no restart',
      policy: await this.runtimeConfigForRuntime(context).setChatArchivePolicy(nextPolicy)
    };
  }

  async commandInventory(input: unknown = {}): Promise<OperatorConsoleCommandSummary[]> {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const selectedConfig = this.configForRuntime(context);
    const loadedPlugins = await this.loadedPluginsForCommandInventory(selectedConfig);
    const router = new CommandRouter(new CommandGuard(this.db, context.whatsAppAccountId, context.runtimeBindingId));
    const i18n = new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId });
    const ownerManager = new OwnerManager(selectedConfig, this.db, new PrismaAuditLogger(this.db), i18n);
    const permissionManager = new PermissionManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId);
    const pluginManager = new PluginManager(
      this.db,
      loadedPlugins.map((plugin) => plugin.manifest),
      new PrismaAuditLogger(this.db),
      { ...pluginManagerOptionsFromConfig(selectedConfig), runtimeBindingId: context.runtimeBindingId }
    );
    const flowEngine = new FlowEngine({} as TransportAdapter, this.db, undefined, undefined, context.runtimeBindingId);

    registerHelpCommand(router, { db: this.db, whatsAppAccountId: context.whatsAppAccountId, runtimeBindingId: context.runtimeBindingId });
    registerOwnerCommands(router, ownerManager, flowEngine, async () => false);
    registerSubownerCommands(router, new SubownerManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId));
    registerAccountCommands(router, new AccountManager(this.db, context.whatsAppAccountId, context.runtimeBindingId));
    registerPermissionCommands(router, permissionManager);
    registerGroupCommands(router, new GroupManager(this.db, new PrismaAuditLogger(this.db), context.whatsAppAccountId, context.runtimeBindingId));
    registerScopeCommands(router, new ScopeManager(this.db, context.whatsAppAccountId));
    registerAuditCommands(router, new AuditService(this.db));
    registerOpsCommands(
      router,
      new OpsService(this.db, context.whatsAppAccountId, context.runtimeBindingId),
      new OutboxService(this.db, new PrismaAuditLogger(this.db), context.runtimeBindingId)
    );
    const archive = this.chatArchiveForRuntime(context);
    const access = this.chatArchiveAccessForRuntime(context);
    registerChatArchiveCommands(router, {
      archive,
      access,
      exporter: new ChatArchiveExportService(archive, access),
      runtimeConfig: this.runtimeConfigForRuntime(context),
      config: selectedConfig,
      flowEngine,
      audit: new PrismaAuditLogger(this.db)
    });
    registerPluginCommands(router, pluginManager, permissionManager);
    registerLanguageCommands(router, i18n);
    for (const plugin of loadedPlugins) {
      await plugin.registerCommands?.(this.pluginCommandContextForInventory({
        plugin,
        router,
        permissionManager,
        selectedConfig,
        flowEngine,
        i18n,
        loadedPlugins
      }));
    }

    const actionsByCommand = operatorConsoleActionsByCommand();
    return router.listCommands().map((command) => {
      const commandName = registeredCommandName(command);
      const operatorConsoleActions = actionsByCommand.get(commandName) ?? [];
      return {
        command: commandName,
        namespace: command.namespace,
        subcommand: command.subcommand,
        pluginId: command.metadata.pluginId,
        plane: command.metadata.plane,
        invocation: command.metadata.invocation,
        conversation: command.metadata.conversation,
        mutation: command.metadata.mutation,
        dangerous: command.metadata.dangerous ?? false,
        permission: command.metadata.permission,
        requiredAccessPlane: command.metadata.requiredAccessPlane,
        requiredBotCapabilities: command.metadata.requiredBotCapabilities ?? [],
        auditAction: command.metadata.auditAction,
        usage: command.metadata.help?.usage,
        familyKey: command.metadata.help?.familyKey,
        descriptionKey: command.metadata.help?.descriptionKey,
        newcomerGuideEligible: isCommandEligibleForNewcomerGuide(command),
        operatorConsoleStatus: operatorConsoleCommandStatus(command.metadata.plane, command.metadata.mutation, operatorConsoleActions),
        operatorConsoleActionIds: operatorConsoleActions.map((action) => action.id)
      };
    });
  }

  private async loadedPluginsForCommandInventory(selectedConfig: AppConfig): Promise<BotPlugin[]> {
    try {
      const runtime = await new PluginRuntimeLoader({
        db: this.db,
        bundledPlugins: BUNDLED_PLUGIN_SOURCES,
        policy: pluginLoadPolicyFromConfig(selectedConfig)
      }).loadPlugins();
      return runtime.plugins;
    } catch {
      return BUNDLED_PLUGINS;
    }
  }

  private pluginCommandContextForInventory(input: {
    plugin: BotPlugin;
    router: CommandRouter;
    permissionManager: PermissionManager;
    selectedConfig: AppConfig;
    flowEngine: FlowEngine;
    i18n: I18nService;
    loadedPlugins: BotPlugin[];
  }): PluginCommandContext {
    const pluginId = input.plugin.manifest.pluginId;
    return {
      router: input.router,
      permissions: input.permissionManager,
      config: input.selectedConfig,
      flowEngine: input.flowEngine,
      queue: {} as never,
      i18n: input.i18n,
      pluginId,
      manifest: input.plugin.manifest,
      dataStore: {} as never,
      ephemeralStore: {} as never,
      configFor: async () => ({}),
      enabledFor: async () => true,
      setConfig: async () => {},
      enqueuePluginJob: async () => {},
      catalog: {
        listManifests: () => input.loadedPlugins.map((plugin) => plugin.manifest),
        enabledFor: async () => true,
        configFor: async () => ({})
      }
    };
  }

  async auditOperatorConsoleSystemAction(actionId: string, body: unknown = {}): Promise<void> {
    await this.auditOperatorConsoleAction(actionId, body);
  }

  async auditOperatorConsoleControlChange(input: {
    auditAction: string;
    controlId: string;
    plane: string;
    storageKind: string;
    runtimeBindingId?: string | undefined;
    scopeId?: string | undefined;
    clear: boolean;
    sensitive: boolean;
  }): Promise<void> {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    await new PrismaAuditLogger(this.db).record({
      actorIdentityId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      action: input.auditAction,
      targetJson: {
        controlId: input.controlId,
        plane: input.plane,
        storageKind: input.storageKind,
        runtimeBindingId: input.runtimeBindingId ?? null,
        scopeId: input.scopeId ?? null
      },
      metadataJson: {
        source: 'operator-console',
        topomareUserId: this.operatorConsoleOwnerUserId,
        operation: input.clear ? 'clear' : 'set',
        sensitiveValueOmitted: input.sensitive
      }
    });
  }

  private async auditOperatorConsoleAction(
    actionId: string,
    body: unknown,
    target: Record<string, unknown> = {}
  ): Promise<void> {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    await new PrismaAuditLogger(this.db).record({
      actorIdentityId,
      action: 'operator_console.action',
      targetJson: { actionId, ...target },
      metadataJson: {
        source: 'operator-console',
        topomareUserId: this.operatorConsoleOwnerUserId,
        inputKeys: body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : []
      }
    });
  }

  private async ensureOperatorConsoleActorIdentityId(): Promise<string> {
    const actor = await this.identityAddresses.ensureIdentity(
      this.operatorConsoleActorWid,
      'Topomare owner'
    );
    return actor.id;
  }

  private async boundOwnerIdentityId(ownerManager: OwnerManager = this.ownerManager): Promise<string> {
    const ownerIdentityId = await ownerManager.getOwnerIdentityId();
    if (!ownerIdentityId) {
      throw httpError(409, 'No bound owner is available for this operator-console action.');
    }
    return ownerIdentityId;
  }

  private cachedContactTransport(): TransportAdapter {
    return {
      getKnownContacts: async () => {
        const contacts = await this.db.waContactSnapshot.findMany({
          where: { active: true },
          select: { wid: true, displayName: true },
          orderBy: { wid: 'asc' }
        });
        return contacts.map((contact) => ({
          wid: contact.wid,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        }));
      },
      isKnownContact: async (wid: string) => Boolean(
        await this.db.waContactSnapshot.findFirst({
          where: { wid, active: true },
          select: { wid: true }
        })
      )
    } as TransportAdapter;
  }

  private async archiveHistoryCandidatesForRuntime(context: SelectedRuntimeContext): Promise<ArchiveHistoryCandidate[]> {
    const [ledgerRows, archivedRows] = await Promise.all([
      this.db.waMessage.groupBy({
        by: ['chatId'],
        where: {
          runtimeBindingId: context.runtimeBindingId
        },
        _count: { _all: true },
        _min: { timestamp: true },
        _max: { timestamp: true },
        orderBy: { _max: { timestamp: 'desc' } }
      }),
      this.db.waMessageSearchDocument.groupBy({
        by: ['chatId'],
        where: {
          runtimeBindingId: context.runtimeBindingId,
          redactedAt: null
        },
        _count: { _all: true },
        _min: { timestamp: true },
        _max: { timestamp: true }
      })
    ]);
    const persistedChatIds = uniqueStrings([
      ...ledgerRows.map((row) => row.chatId),
      ...archivedRows.map((row) => row.chatId)
    ].filter(Boolean));
    const persistedGroupChatIds = persistedChatIds.filter(isGroupChatId);

    const storedGroupRows = await this.db.groupRegistry.findMany({
      where: {
        runtimeBindingId: context.runtimeBindingId,
        OR: [
          ...(persistedGroupChatIds.length > 0 ? [{ chatId: { in: persistedGroupChatIds } }] : []),
          { enrollmentStatus: { in: [EnrollmentStatus.DISCOVERED, EnrollmentStatus.ENROLLED] } }
        ]
      },
      include: {
        communityMetadata: true,
        scopes: {
          orderBy: { id: 'asc' },
          include: {
            scope: {
              select: {
                id: true,
                name: true,
                kind: true
              }
            }
          }
        }
      }
    });
    const groupRows = storedGroupRows.filter((row) => isGroupChatId(row.chatId));
    const chatIds = uniqueStrings([
      ...persistedChatIds,
      ...groupRows.map((row) => row.chatId)
    ]);
    if (chatIds.length === 0) {
      return [];
    }

    const privateChatIds = chatIds.filter((chatId) => !isGroupChatId(chatId));
    const [chatRows, contacts] = await Promise.all([
      this.db.waChat.findMany({
        where: {
          runtimeBindingId: context.runtimeBindingId,
          chatId: { in: chatIds }
        },
        select: {
          chatId: true,
          context: true,
          displayName: true,
          lastMessageAt: true,
          groupId: true
        }
      }),
      privateChatIds.length > 0
        ? this.db.waContactSnapshot.findMany({
          where: {
            wid: { in: privateChatIds },
            active: true
          },
          select: {
            wid: true,
            displayName: true
          }
        })
        : Promise.resolve([])
    ]);

    const chatsById = new Map(chatRows.map((row) => [row.chatId, row]));
    const groupsByChatId = new Map(groupRows.map((row) => [row.chatId, row]));
    const contactNames = new Map(contacts.flatMap((contact) => {
      const displayName = contact.displayName?.trim();
      return displayName ? [[contact.wid, displayName] as const] : [];
    }));
    const privateIdentityDetails = await this.privateHistoryCandidateIdentityDetails(
      context,
      privateChatIds,
      new Set(contacts.map((contact) => contact.wid))
    );
    const ledgerByChatId = new Map(ledgerRows.map((row) => [row.chatId, row]));
    const archivedByChatId = new Map(archivedRows.map((row) => [row.chatId, row]));

    return chatIds
      .flatMap((chatId): ArchiveHistoryCandidate[] => {
        const chat = chatsById.get(chatId);
        const group = groupsByChatId.get(chatId);
        if (group?.communityMetadata?.isCommunity === true) {
          return [];
        }
        const ledger = ledgerByChatId.get(chatId);
        const archived = archivedByChatId.get(chatId);
        const contextKind = isGroupChatId(chatId) || chat?.context === PrismaChatContext.GROUP ? 'group' : 'private';
        const knownType = contextKind === 'private' ? privateIdentityDetails.knownTypes.get(chatId) : undefined;
        if (contextKind === 'private' && !knownType) {
          return [];
        }
        const scopes = group?.scopes.map((row) => ({
          id: row.scope.id,
          name: row.scope.name,
          kind: row.scope.kind
        })) ?? [];
        const scoped = scopes.length > 0;
        const category: ArchiveHistoryCandidateCategory = contextKind === 'private'
          ? 'private'
          : scoped
            ? 'scoped'
            : group
              ? 'unscoped-managed'
              : 'unmanaged-group';
        return [{
          chatId,
          chatDisplayName: chatDisplayNameForHistoryCandidate({
            chatId,
            chatDisplayName: chat?.displayName,
            groupDisplayName: group?.displayName,
            contactDisplayName: contactNames.get(chatId) ?? privateIdentityDetails.displayNames.get(chatId)
          }),
          context: contextKind,
          category,
          ...(knownType ? { knownType } : {}),
          scoped,
          scopes,
          archivedMessageCount: archived?._count._all ?? 0,
          ledgerMessageCount: ledger?._count._all ?? 0,
          firstMessageAt: earliestDate(ledger?._min.timestamp, archived?._min.timestamp),
          lastMessageAt: latestDate(ledger?._max.timestamp, archived?._max.timestamp, chat?.lastMessageAt),
          ...(group?.id ? { groupId: group.id } : {}),
          enrollmentStatus: group?.enrollmentStatus ?? null,
          managementMode: group?.managementMode ?? null,
          retired: group?.enrollmentStatus === EnrollmentStatus.LEFT
        }];
      })
      .sort((left, right) =>
        historyCandidateSortOrder(left) - historyCandidateSortOrder(right) ||
        left.chatDisplayName.localeCompare(right.chatDisplayName) ||
        left.chatId.localeCompare(right.chatId)
      );
  }

  private async privateHistoryCandidateIdentityDetails(
    context: SelectedRuntimeContext,
    privateChatIds: string[],
    activeContactWids: Set<string>
  ): Promise<PrivateHistoryCandidateIdentityDetails> {
    const requestedChatIds = uniqueStrings(privateChatIds);
    const knownTypes = new Map<string, KnownTypeFilter>();
    const displayNames = new Map<string, string>();

    const resolutions = new Map<string, Awaited<ReturnType<IdentityAddressService['resolveStableIdentity']>>>();
    const resolve = async (wid: string) => {
      const cached = resolutions.get(wid);
      if (cached) return cached;
      const resolved = await this.identityAddresses.resolveStableIdentity(wid);
      resolutions.set(wid, resolved);
      return resolved;
    };
    const requestedByIdentityId = new Map<string, string[]>();
    await Promise.all(requestedChatIds.map(async (chatId) => {
      try {
        const identity = await resolve(chatId);
        requestedByIdentityId.set(identity.identityId, [
          ...(requestedByIdentityId.get(identity.identityId) ?? []),
          chatId
        ]);
      } catch {
        // Unknown private archive addresses stay hidden until the platform has
        // an authoritative identity and a known access/contact classification.
      }
    }));

    await Promise.all([...activeContactWids].map(async (wid) => {
      try {
        const identity = await resolve(wid);
        for (const chatId of requestedByIdentityId.get(identity.identityId) ?? []) {
          knownTypes.set(chatId, 'bot_contact');
        }
      } catch {
        // A contact without an authoritative identity is not a safe candidate.
      }
    }));

    const db = this.db as PrismaClient & {
      waIdentity?: {
        findMany(args: PrismaClient['waIdentity']['findMany'] extends (args: infer Args) => unknown ? Args : never): Promise<Array<{
          id: string;
          displayName: string | null;
          accessRecords: Array<{ plane: KnownAccessPlane; sourceKind: KnownAccessSourceKind }>;
        }>>;
      };
      whatsAppSession?: {
        findMany(args: PrismaClient['whatsAppSession']['findMany'] extends (args: infer Args) => unknown ? Args : never): Promise<Array<{ wid: string | null }>>;
      };
    };

    const ownerSessions = db.whatsAppSession?.findMany
      ? await db.whatsAppSession.findMany({
        where: {
          runtimeBindings: { some: { id: context.runtimeBindingId } },
          wid: { not: null }
        },
        select: { wid: true }
      }).catch(() => [])
      : [];
    await Promise.all(ownerSessions.map(async (session) => {
      if (!session.wid) return;
      try {
        const identity = await resolve(session.wid);
        for (const chatId of requestedByIdentityId.get(identity.identityId) ?? []) {
          knownTypes.set(chatId, 'bot_admin');
        }
      } catch {
        // A session without an authoritative identity is not a safe candidate.
      }
    }));

    const identities = db.waIdentity?.findMany
      ? await db.waIdentity.findMany({
        where: {
          id: { in: [...requestedByIdentityId.keys()] }
        },
        select: {
          id: true,
          displayName: true,
          accessRecords: {
            where: {
              runtimeBindingId: context.runtimeBindingId,
              active: true
            },
            select: {
              plane: true,
              sourceKind: true
            }
          }
        }
      }).catch(() => [])
      : [];

    for (const identity of identities) {
      const chatIds = requestedByIdentityId.get(identity.id) ?? [];
      if (chatIds.length === 0) {
        continue;
      }
      const displayName = identity.displayName?.trim();
      if (displayName) {
        for (const chatId of chatIds) {
          displayNames.set(chatId, displayName);
        }
      }
      const accessType = knownTypeFromAccessRecords(identity.accessRecords);
      if (!accessType) {
        continue;
      }
      for (const chatId of chatIds) {
        knownTypes.set(chatId, strongerKnownType(knownTypes.get(chatId), accessType));
      }
    }

    return { knownTypes, displayNames };
  }
}

function languageScope(scope?: { kind: LocalePreferenceSubjectKind; subjectId: string } | undefined): LanguagePackScope {
  return scope ?? { kind: 'GLOBAL', subjectId: 'global' };
}

function collectDefaultLanguageCatalogs(): Record<string, MessageCatalog> {
  const catalogs: Record<string, MessageCatalog> = {
    [CORE_MESSAGE_NAMESPACE]: CORE_EN_MESSAGES
  };
  for (const { manifest } of OFFICIAL_PLUGINS) {
    if (catalogs[manifest.messageNamespace]) {
      throw new Error(`Duplicate message namespace: ${manifest.messageNamespace}`);
    }
    catalogs[manifest.messageNamespace] = manifest.defaultMessages;
  }
  return catalogs;
}

function languageGenerationResponse(
  result: LanguagePackGenerationResult,
  outDir: string,
  checked: boolean,
  installed: Awaited<ReturnType<I18nService['installFromDirectory']>> | undefined
) {
  return {
    checked,
    outDir,
    manifest: result.manifest,
    summary: {
      ...result.summary,
      counts: {
        added: countLanguageKeys(result.summary.addedKeys),
        obsolete: countLanguageKeys(result.summary.obsoleteKeys),
        missingTranslations: countLanguageKeys(result.summary.missingTranslationKeys),
        staleTranslations: countLanguageKeys(result.summary.staleTranslationKeys),
        translated: countLanguageKeys(result.summary.translatedKeys),
        translationFailures: countLanguageKeys(result.summary.translationFailedKeys),
        translationWarnings: countLanguageKeys(result.summary.translationWarningKeys)
      }
    },
    ...(installed ? { installed } : {})
  };
}

function countLanguageKeys(record: Record<string, string[]>): number {
  return Object.values(record).reduce((sum, values) => sum + values.length, 0);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)].sort((left, right) => left.localeCompare(right));
}

function isGroupChatId(chatId: string): boolean {
  return chatId.trim().toLowerCase().endsWith('@g.us');
}

function chatDisplayNameForHistoryCandidate(input: {
  chatId: string;
  chatDisplayName?: string | null | undefined;
  groupDisplayName?: string | null | undefined;
  contactDisplayName?: string | null | undefined;
}): string {
  return humanReadableChatName(input.chatDisplayName, input.chatId) ||
    humanReadableChatName(input.groupDisplayName, input.chatId) ||
    humanReadableChatName(input.contactDisplayName, input.chatId) ||
    input.chatId;
}

function humanReadableChatName(value: string | null | undefined, chatId: string): string | undefined {
  const displayName = value?.trim();
  return displayName && displayName !== chatId ? displayName : undefined;
}

function earliestDate(...values: Array<Date | null | undefined>): Date | null {
  const dates = values.filter((value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()));
  if (dates.length === 0) {
    return null;
  }
  return new Date(Math.min(...dates.map((date) => date.getTime())));
}

function latestDate(...values: Array<Date | null | undefined>): Date | null {
  const dates = values.filter((value): value is Date => value instanceof Date && !Number.isNaN(value.getTime()));
  if (dates.length === 0) {
    return null;
  }
  return new Date(Math.max(...dates.map((date) => date.getTime())));
}

function historyCandidateSortOrder(candidate: ArchiveHistoryCandidate): number {
  switch (candidate.category) {
    case 'scoped':
      return 0;
    case 'unscoped-managed':
      return 1;
    case 'unmanaged-group':
      return 2;
    case 'private':
      return 3;
    default:
      return 4;
  }
}

function archivePolicyStatus(policy: ChatArchivePolicy, scopeLineageIds: string[]): Record<string, unknown> {
  if (policy.archiveAllManagedGroups !== false) {
    return {
      active: true,
      source: 'archiveAllManagedGroups',
      retentionDays: policy.retentionDays ?? null,
      configuredScopeIds: policy.scopeIds ?? [],
      matchedScopeIds: []
    };
  }
  const configuredScopeIds = uniqueStrings((policy.scopeIds ?? []).map((scopeId) => scopeId.trim()).filter(Boolean));
  const matchedScopeIds = scopeLineageIds.filter((scopeId) => configuredScopeIds.includes(scopeId));
  return {
    active: matchedScopeIds.length > 0,
    source: matchedScopeIds.length > 0 ? 'scopeIds' : 'inactive',
    retentionDays: policy.retentionDays ?? null,
    configuredScopeIds,
    matchedScopeIds
  };
}

function sendGroupHistorySince(historyDays: number | null): Date | undefined {
  return historyDays ? new Date(Date.now() - historyDays * SEND_GROUP_HISTORY_DAY_MS) : undefined;
}

function sendGroupHistoryCoverageResult(coverage: ChatArchiveExportCoverage) {
  return {
    completeness: coverage.completeness,
    totalMessageCount: coverage.totalMessageCount,
    includedMessageCount: coverage.includedMessageCount,
    omittedMessageCount: coverage.omittedMessageCount,
    includedRange: coverage.includedRange ? {
      firstMessageAt: coverage.includedRange.firstMessageAt.toISOString(),
      lastMessageAt: coverage.includedRange.lastMessageAt.toISOString()
    } : null,
    omittedRange: coverage.omittedRange ? {
      firstMessageAt: coverage.omittedRange.firstMessageAt.toISOString(),
      lastMessageAt: coverage.omittedRange.lastMessageAt.toISOString()
    } : null,
    overflowStrategy: coverage.overflowStrategy
  };
}

function archiveHistoryPreparationWarnings(
  archivePolicyActive: boolean,
  groups: Array<{
    empty: boolean;
    exportError?: string | undefined;
  }>
): string[] {
  const warnings: string[] = [];
  if (!archivePolicyActive) {
    warnings.push('Archive policy is inactive for this scope.');
  }
  if (groups.length === 0) {
    warnings.push('No enrolled managed groups resolve to this scope.');
  }
  if (groups.some((group) => group.empty)) {
    warnings.push('One or more groups have no retained archive messages.');
  }
  if (groups.some((group) => group.exportError)) {
    warnings.push('One or more PDF export estimates could not be generated.');
  }
  return warnings;
}

function isPathInside(root: string, candidate: string): boolean {
  const relative = path.relative(root, candidate);
  return relative !== '' && !relative.startsWith('..') && !path.isAbsolute(relative);
}

function isNodeError(error: unknown): error is NodeJS.ErrnoException {
  return error instanceof Error && 'code' in error;
}

function summarizeNativeControlValue(value: unknown): unknown {
  if (Array.isArray(value)) {
    return { kind: 'array', count: value.length };
  }
  if (isRecord(value)) {
    return { kind: 'object', keys: Object.keys(value).sort() };
  }
  return { kind: typeof value };
}

function summarizeNativeControlResult(result: unknown): unknown {
  if (!isRecord(result)) {
    return { kind: typeof result };
  }
  const stepSummary = summarizeOperationSteps(result.steps);
  const participantSummary = summarizeParticipantResults(result.results);
  return {
    kind: 'object',
    keys: Object.keys(result).sort(),
    ...(typeof result.chatId === 'string' ? { chatId: result.chatId } : {}),
    ...(typeof result.controlId === 'string' ? { controlId: result.controlId } : {}),
    ...(typeof result.status === 'string' ? { status: result.status } : {}),
    ...(stepSummary ? { steps: stepSummary } : {}),
    ...(participantSummary ? { participants: participantSummary } : {})
  };
}

function summarizeNativeControlFailure(error: unknown): Record<string, unknown> {
  const errorRecord = isRecord(error) ? error : undefined;
  const code = safeNativeControlErrorCode(errorRecord?.code);
  const statusCode = safeNativeControlErrorStatus(errorRecord?.statusCode)
    ?? safeNativeControlErrorStatus(errorRecord?.status);
  const retryAfterMs = safeNativeControlRetryAfterMs(errorRecord?.retryAfterMs);
  const retryAt = safeNativeControlRetryAt(errorRecord?.retryAt);
  return {
    ...(code !== undefined ? { code } : {}),
    ...(statusCode !== undefined ? { statusCode } : {}),
    message: sanitizeNativeControlErrorMessage(errorMessageText(error)),
    ...(retryAfterMs !== undefined ? { retryAfterMs } : {}),
    ...(retryAt !== undefined ? { retryAt } : {})
  };
}

function safeNativeControlErrorCode(value: unknown): string | number | undefined {
  if (typeof value === 'number' && Number.isSafeInteger(value)) {
    return value;
  }
  if (typeof value !== 'string') {
    return undefined;
  }
  const code = value.trim();
  return /^[A-Za-z0-9._:-]{1,80}$/.test(code) ? code : undefined;
}

function safeNativeControlErrorStatus(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isInteger(value) && value >= 100 && value <= 599
    ? value
    : undefined;
}

function safeNativeControlRetryAfterMs(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0
    ? value
    : undefined;
}

function safeNativeControlRetryAt(value: unknown): string | undefined {
  const timestamp = value instanceof Date
    ? value.getTime()
    : typeof value === 'string'
      ? Date.parse(value)
      : Number.NaN;
  return Number.isFinite(timestamp) ? new Date(timestamp).toISOString() : undefined;
}

function sanitizeNativeControlErrorMessage(value: string): string {
  const sanitized = value
    .replace(/[\r\n\t]+/g, ' ')
    .replace(/\{[^{}]*\}|\[[^\[\]]*\]|<html\b.*$/gi, '[details omitted]')
    .replace(/\b[^\s@]+@(?:s\.whatsapp\.net|c\.us|lid|g\.us|broadcast|newsletter)\b/gi, '[whatsapp-id]')
    .replace(/\bbearer\s+[^\s,;]+/gi, 'Bearer [redacted]')
    .replace(/\b(?:token|secret|password|passphrase|authorization|cookie|session|api[_-]?key)\b\s*[:=]\s*(?:"[^"]*"|'[^']*'|[^\s,;]+)/gi, '[credential]=[redacted]')
    .replace(/\b(?:daemon\s+)?(?:response\s+)?(?:body|payload)\b\s*[:=]\s*.+$/i, 'response body=[omitted]')
    .replace(/\b[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\b/g, '[redacted]')
    .trim();
  const message = sanitized || 'Native WhatsApp control mutation failed.';
  return message.length <= 240 ? message : `${message.slice(0, 239)}…`;
}

type NativeControlMutationStatus = 'queued' | 'running' | 'succeeded' | 'partial' | 'failed';

export function durableDismantleResultComplete(result: unknown): boolean {
  if (!isRecord(result) || result.whatsAppAbsenceVerified !== true) {
    return false;
  }
  if (!Array.isArray(result.childResults)) {
    return true;
  }
  return result.communityDeactivated === true && result.childResults.every(durableDismantleResultComplete);
}

function nativeControlMutationStatus(result: unknown): NativeControlMutationStatus {
  if (!isRecord(result)) {
    return 'succeeded';
  }
  if (
    result.status === 'queued' ||
    result.status === 'running' ||
    result.status === 'partial' ||
    result.status === 'failed' ||
    result.status === 'succeeded'
  ) {
    return result.status;
  }
  const stepSummary = summarizeOperationSteps(result.steps);
  if (stepSummary && stepSummary.failedCount > 0) {
    return stepSummary.failedCount === stepSummary.count ? 'failed' : 'partial';
  }
  const participantSummary = summarizeParticipantResults(result.results);
  if (participantSummary && participantSummary.failedCount > 0) {
    return participantSummary.failedCount === participantSummary.count ? 'failed' : 'partial';
  }
  return 'succeeded';
}

function summarizeOperationSteps(value: unknown): {
  count: number;
  failedCount: number;
  failed?: Array<{ name: string; status: string; message?: string | undefined }> | undefined;
} | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const failed = value
    .filter((step) => isRecord(step) && (step.status === 'failed' || step.status === 'partial'))
    .map((step) => ({
      name: typeof step.name === 'string' ? step.name : 'unknown',
      status: typeof step.status === 'string' ? step.status : 'unknown',
      ...(typeof step.message === 'string' ? { message: step.message } : {})
    }));
  return {
    count: value.length,
    failedCount: failed.length,
    ...(failed.length ? { failed } : {})
  };
}

function summarizeParticipantResults(value: unknown): {
  count: number;
  failedCount: number;
  failed?: Array<{ participantWid: string; status: string; message?: string | undefined }> | undefined;
} | undefined {
  if (!Array.isArray(value)) {
    return undefined;
  }
  const participantResults = value.filter((entry): entry is Record<string, unknown> =>
    isRecord(entry) && typeof entry.participantWid === 'string'
  );
  if (!participantResults.length) {
    return undefined;
  }
  const failed = participantResults
    .filter((entry) => entry.status === 'failed' || entry.status === 'partial')
    .map((entry) => ({
      participantWid: typeof entry.participantWid === 'string' ? entry.participantWid : 'unknown',
      status: typeof entry.status === 'string' ? entry.status : 'unknown',
      ...(typeof entry.message === 'string' ? { message: entry.message } : {})
    }));
  return {
    count: participantResults.length,
    failedCount: failed.length,
    ...(failed.length ? { failed } : {})
  };
}

function summarizeNativeBulkResults(results: Array<{ status?: unknown }>): Record<string, number> {
  return results.reduce<Record<string, number>>((summary, result) => {
    const status = typeof result.status === 'string' ? result.status : 'unknown';
    summary[status] = (summary[status] ?? 0) + 1;
    return summary;
  }, {});
}

function errorMessageText(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isRetryableRuntimeBridgeFailure(error: unknown): boolean {
  if (!isRecord(error)) {
    return false;
  }
  return error.statusCode === 502 || error.statusCode === 503 || error.statusCode === 504;
}

function waitForDurableOperationBridgeRetry(): Promise<void> {
  return new Promise((resolve) => {
    const timer = setTimeout(resolve, DURABLE_OPERATION_BRIDGE_RETRY_MS);
    if (typeof timer === 'object' && typeof timer.unref === 'function') {
      timer.unref();
    }
  });
}

function parseKnownType(value: string | undefined): KnownTypeFilter | undefined {
  return value === 'bot_admin' || value === 'bot_group' || value === 'bot_contact' ? value : undefined;
}

function knownTypeFromAccessRecords(
  records: Array<{ plane: KnownAccessPlane; sourceKind: KnownAccessSourceKind }>
): KnownTypeFilter | undefined {
  if (records.some((record) => record.plane === KnownAccessPlane.BOT_ADMIN)) {
    return 'bot_admin';
  }
  if (records.some((record) =>
    record.plane === KnownAccessPlane.GROUP_ADMIN ||
    record.plane === KnownAccessPlane.GROUP_MEMBER ||
    record.sourceKind === KnownAccessSourceKind.MANAGED_GROUP_ADMIN ||
    record.sourceKind === KnownAccessSourceKind.MANAGED_GROUP_MEMBER
  )) {
    return 'bot_group';
  }
  return undefined;
}

function strongerKnownType(current: KnownTypeFilter | undefined, next: KnownTypeFilter): KnownTypeFilter {
  return knownTypeRank(next) > knownTypeRank(current) ? next : current ?? next;
}

function knownTypeRank(value: KnownTypeFilter | undefined): number {
  switch (value) {
    case 'bot_admin':
      return 3;
    case 'bot_group':
      return 2;
    case 'bot_contact':
      return 1;
    default:
      return 0;
  }
}

function parseAccessPlane(value: string | undefined): AccessPlaneFilter | undefined {
  return value === 'bot_admin' || value === 'group_admin' || value === 'group_member' ? value : undefined;
}

function runtimeBridgeActionBody(body: unknown): unknown {
  if (!isRecord(body)) {
    return body ?? {};
  }
  const { confirm: _confirm, runtimeBindingId: _runtimeBindingId, envFile: _envFile, ...runtimeBody } = body;
  return runtimeBody;
}

function operatorActionBodyWithDefaults(action: { defaultInput?: Record<string, unknown> | undefined }, body: unknown): unknown {
  if (!action.defaultInput) {
    return body ?? {};
  }
  if (!isRecord(body)) {
    return { ...action.defaultInput };
  }
  return { ...action.defaultInput, ...body };
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}

function operatorConsoleCommandStatus(
  plane: string,
  mutation: string,
  actions: Array<{ mutation: string; status: string }>
): OperatorConsoleCommandSurfaceStatus {
  if (actions.some((action) => action.status === 'runtime_bridge_required')) {
    return 'runtime_bridge_required';
  }
  if (actions.length > 0) {
    return 'implemented';
  }
  return plane === 'bot_admin' ? 'missing' : 'intentionally_excluded';
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function calendarEventsOrEmpty(
  registry: ReturnType<typeof createPluginDatabaseRegistry>,
  scopeId: string,
  calendarId: string
) {
  try {
    return listCalendarEvents(eventsDatabase(registry), scopeId, calendarId);
  } catch (error) {
    if (isMissingPluginDatabaseTable(error)) {
      return [];
    }
    throw error;
  }
}

function officialEventsScopeEventSummary(
  event: StoredEventRecord,
  votes: EventVoteSummarySelection[],
  artifacts: ReturnType<typeof listEventAnnouncementMessages>
): OfficialEventsScopeEventSummary {
  const attendanceOptionIds = new Set(event.pollOptions
    .filter((option) => {
      const responseClass = event.responseClasses.find((candidate) => candidate.id === option.responseClassId);
      return responseClass?.includeInAttendanceCount === true;
    })
    .map((option) => option.id));
  const attendanceCount = attendanceOptionIds.size
    ? votes.filter((vote) => vote.selectedOptionIds.some((optionId) => attendanceOptionIds.has(optionId))).length
    : 0;
  return {
    id: event.id,
    title: event.subgroupTitle || event.groupTitle || event.pollQuestion || event.id,
    profileId: event.profileId,
    profileLabel: event.profileLabel,
    origin: event.origin,
    eventStatus: event.eventStatus,
    groupLifecycleStatus: event.groupLifecycleStatus,
    calendarStatus: event.calendarStatus,
    calendarId: event.calendarId ?? '',
    calendarOwnershipStatus: event.calendarOwnershipStatus,
    actorLabel: event.actorLabel,
    actorWid: event.actorWid,
    startsAt: event.startsAt,
    startsAtUtc: event.startsAtUtc || event.startsAt,
    endsAt: event.endsAt,
    spanKind: event.spanKind,
    timezone: event.timezone,
    localDate: event.localDate ?? '',
    localTime: event.localTime ?? '',
    place: event.place ?? '',
    answers: event.answers,
    closeAt: event.closeAt,
    cleanupAt: event.cleanupAt,
    pollWaMsgId: event.pollWaMsgId ?? '',
    pollQuestion: event.pollQuestion ?? '',
    subgroupChatId: event.subgroupChatId ?? '',
    subgroupTitle: event.subgroupTitle ?? '',
    groupTitle: event.groupTitle,
    voteCount: votes.length,
    attendanceCount,
    createdAt: event.createdAt,
    updatedAt: event.updatedAt,
    closedAt: event.closedAt ?? '',
    cleanedAt: event.cleanedAt ?? '',
    cancelledAt: event.cancelledAt ?? '',
    cancelledByLabel: event.cancelledByLabel ?? '',
    cancelReason: event.cancelReason ?? '',
    error: event.error ?? '',
    cancellationArtifactCleanup: {
      pending: artifacts.filter((artifact) => artifact.deletionStatus === 'pending').length,
      confirmed: artifacts.filter((artifact) => artifact.deletionStatus === 'confirmed').length,
      unconfirmed: artifacts.filter((artifact) => artifact.deletionStatus === 'unconfirmed').length,
      rejected: artifacts.filter((artifact) => artifact.deletionStatus === 'rejected').length,
      failed: artifacts.filter((artifact) => artifact.deletionStatus === 'failed').length
    }
  };
}

type EventVoteSummarySelection = Pick<StoredEventVote, 'selectedOptionIds'>;

async function calendarFileUpdatedAt(
  appConfig: AppConfig,
  config: ReturnType<typeof parseEventsConfig>,
  scopeId: string,
  calendarId: string
): Promise<string> {
  const calendar = config.calendars.find((candidate) => candidate.id === calendarId);
  if (!calendar) {
    return '';
  }
  try {
    return (await stat(scopeCalendarPath(appConfig, calendar, scopeId))).mtime.toISOString();
  } catch (error) {
    if (isMissingFile(error)) {
      return '';
    }
    throw error;
  }
}

function publicationStateFromStored(status: StoredCalendarPublicationStatus | undefined): Partial<{
  endpointUrl: string;
  feedId: string;
  label: string;
  subscriptionUrl: string;
  calendarUrl: string;
  updatedAt: string;
  error: string;
  lastSuccessAt: string;
  lastErrorAt: string;
}> {
  if (!status) {
    return {};
  }
  const updatedAt = status.targetUpdatedAt ?? status.lastSuccessAt;
  return {
    ...(status.endpointUrl ? { endpointUrl: status.endpointUrl } : {}),
    ...(status.feedId ? { feedId: status.feedId } : {}),
    ...(status.label ? { label: status.label } : {}),
    ...(status.subscriptionUrl ? { subscriptionUrl: status.subscriptionUrl } : {}),
    ...(status.calendarUrl ? { calendarUrl: status.calendarUrl } : {}),
    ...(updatedAt ? { updatedAt } : {}),
    ...(status.lastError ? { error: status.lastError } : {}),
    ...(status.lastSuccessAt ? { lastSuccessAt: status.lastSuccessAt } : {}),
    ...(status.lastErrorAt ? { lastErrorAt: status.lastErrorAt } : {})
  };
}

function eventsGroupOption(chatId: string, displayName: string): OfficialEventsAdoptionOption {
  const label = displayName?.trim() || chatId;
  return {
    value: chatId,
    label,
    chatId
  };
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT');
}

function eventsProfileOrThrow(config: ReturnType<typeof parseEventsConfig>, profileId: string): ReturnType<typeof parseEventsConfig>['eventProfiles'][number] {
  const profile = config.eventProfiles.find((candidate) => candidate.id === profileId);
  if (!profile) {
    throw httpError(404, `Unknown event profile: ${profileId}`);
  }
  return profile;
}

function eventProfileWithRenamedQuestionKey(
  profile: ReturnType<typeof parseEventsConfig>['eventProfiles'][number],
  oldKey: string,
  newKey: string
): ReturnType<typeof parseEventsConfig>['eventProfiles'][number] {
  const renameTemplateToken = (template: string | undefined): string | undefined => template === undefined
    ? undefined
    : renameEventTemplateToken(template, oldKey, newKey);
  const conditionalTokens = profile.questions.map((question) => question.key);
  const renameConditionalTextToken = (source: string): string => renameEventConditionalTextToken(
    source,
    oldKey,
    newKey,
    conditionalTokens
  );
  const renamed = eventProfileSchema.safeParse({
    ...profile,
    optionalPromptSuffix: renameConditionalTextToken(profile.optionalPromptSuffix),
    startsAtDateQuestionKey: profile.startsAtDateQuestionKey === oldKey ? newKey : profile.startsAtDateQuestionKey,
    startsAtTimeQuestionKey: profile.startsAtTimeQuestionKey === oldKey ? newKey : profile.startsAtTimeQuestionKey,
    location: profile.location.source === 'question' && profile.location.questionKey === oldKey
      ? { ...profile.location, questionKey: newKey }
      : profile.location,
    questions: profile.questions.map((question) => ({
      ...question,
      key: question.key === oldKey ? newKey : question.key,
      prompt: renameConditionalTextToken(question.prompt),
      choices: question.choices.map((choice) => ({
        ...choice,
        label: renameConditionalTextToken(choice.label)
      }))
    })),
    poll: {
      ...profile.poll,
      titleTemplate: renameTemplateToken(profile.poll.titleTemplate),
      options: profile.poll.options.map((option) => ({
        ...option,
        label: renameConditionalTextToken(option.label)
      }))
    },
    group: {
      ...profile.group,
      titleTemplate: renameTemplateToken(profile.group.titleTemplate)
    },
    eventGroupHint: {
      ...profile.eventGroupHint,
      template: renameTemplateToken(profile.eventGroupHint.template)
    },
    eventEditAnnouncement: {
      ...profile.eventEditAnnouncement,
      template: renameTemplateToken(profile.eventEditAnnouncement.template)
    },
    calendar: {
      ...profile.calendar,
      titleTemplate: renameTemplateToken(profile.calendar.titleTemplate),
      descriptionTemplate: renameTemplateToken(profile.calendar.descriptionTemplate),
      hint: {
        ...profile.calendar.hint,
        template: renameTemplateToken(profile.calendar.hint.template)
      }
    },
    weather: {
      ...profile.weather,
      template: renameTemplateToken(profile.weather.template)
    }
  });
  if (!renamed.success) {
    throw httpError(400, renamed.error.issues[0]?.message ?? 'The renamed event profile is invalid.');
  }
  return renamed.data;
}

function eventsCalendarOrThrow(config: ReturnType<typeof parseEventsConfig>, calendarId: string): ReturnType<typeof parseEventsConfig>['calendars'][number] {
  const calendar = config.calendars.find((candidate) => candidate.id === calendarId);
  if (!calendar) {
    throw httpError(404, `Unknown event calendar: ${calendarId}`);
  }
  return calendar;
}

function eventsConfigWithUpdatedCalendar(
  config: ReturnType<typeof parseEventsConfig>,
  calendarId: string,
  update: (calendar: ReturnType<typeof parseEventsConfig>['calendars'][number]) => ReturnType<typeof parseEventsConfig>['calendars'][number]
): ReturnType<typeof parseEventsConfig> {
  return {
    ...config,
    calendars: config.calendars.map((calendar) => calendar.id === calendarId ? update(calendar) : calendar)
  };
}

function pollTitleFromArchive(payload: unknown, bodyText: string, fallback: string): string {
  const payloadRecord = isRecord(payload) ? payload : {};
  const poll = isRecord(payloadRecord.poll) ? payloadRecord.poll : {};
  const title = typeof poll.question === 'string' ? poll.question.trim() : '';
  if (title) {
    return title;
  }
  const display = bodyText.trim().replace(/^\[poll\]\s*/i, '').trim();
  return display || fallback;
}

function isMissingPluginDatabaseTable(error: unknown): boolean {
  const message = error instanceof Error ? error.message : String(error);
  return /\bno such table\b/i.test(message);
}

function safeFilename(value: string): string {
  return value.trim().replace(/[^A-Za-z0-9_.-]+/g, '_').replace(/^\.+/, '') || 'calendar';
}

function groupStateMutationOrThrow<T extends { kind: string; chatId?: string }>(result: T): T {
  if (result.kind === 'not-found') {
    throw httpError(404, `Unknown group: ${result.chatId ?? 'unknown'}`);
  }
  if (result.kind === 'rejected') {
    const reason = 'reason' in result ? String(result.reason) : 'state-transition-rejected';
    throw httpError(409, `Group state transition rejected: ${reason}.`);
  }
  return result;
}

function permissionActionResultOrThrow<T extends { ok: boolean }>(result: T): T {
  if (result.ok) {
    return result;
  }
  const failure = result as T & {
    reason?: string | undefined;
    action?: string | undefined;
    scopeId?: string | undefined;
    targetWid?: string | undefined;
    identityIds?: string[] | undefined;
  };
  switch (failure.reason) {
    case 'unknown-permission':
      throw httpError(404, `Unknown permission action: ${failure.action ?? 'unknown'}.`);
    case 'scope-not-found':
      throw httpError(404, `Unknown scope: ${failure.scopeId ?? 'global'}.`);
    case 'principal-not-found':
      throw httpError(404, `Unknown identity: ${failure.targetWid ?? 'unknown'}.`);
    case 'identity-not-found':
      throw httpError(404, `Unknown identities: ${(failure.identityIds ?? []).join(', ') || 'unknown'}.`);
    case 'unsafe-owner-deny':
      throw httpError(
        409,
        `Refusing to deny owner-critical permission ${failure.action ?? 'unknown'} for bound owner ${failure.targetWid ?? 'unknown'}.`
      );
    default:
      throw httpError(409, `Permission action rejected: ${failure.reason ?? 'unknown failure'}.`);
  }
}

function isIdempotentPermissionReconcileNoop(actionId: string, result: unknown): boolean {
  return actionId === 'permission.reconcileAllows' && isRecord(result) && result.changed === false;
}

function httpError(statusCode: number, message: string): Error & { statusCode: number } {
  const error = new Error(message) as Error & { statusCode: number };
  error.statusCode = statusCode;
  return error;
}

function boundedLimit(value: number | undefined, fallback: number, max: number): number {
  if (!Number.isInteger(value) || !value || value <= 0) {
    return fallback;
  }
  return Math.min(value, max);
}

function firstQueryValue(value: unknown): unknown {
  return Array.isArray(value) ? value[0] : value;
}

function booleanQueryValue(value: unknown): unknown {
  const queryValue = firstQueryValue(value);
  if (queryValue === undefined || queryValue === null || queryValue === '') {
    return undefined;
  }
  if (typeof queryValue === 'boolean') {
    return queryValue;
  }
  if (typeof queryValue === 'string') {
    const normalized = queryValue.trim().toLowerCase();
    if (['1', 'true', 'yes', 'on'].includes(normalized)) {
      return true;
    }
    if (['0', 'false', 'no', 'off'].includes(normalized)) {
      return false;
    }
  }
  return queryValue;
}

function parseIsoDate(value: string, label: string): Date {
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    throw new Error(`Invalid ${label} date: ${value}`);
  }
  if (label === 'until' && /^\d{4}-\d{2}-\d{2}$/.test(value)) {
    return new Date(date.getTime() + 24 * 60 * 60 * 1000);
  }
  return date;
}

function parseArchiveFormat(value: string | undefined): ChatArchiveExportFormat {
  if (value === 'txt' || value === 'json' || value === 'html' || value === 'pdf' || value === undefined || value === '') {
    return value || 'pdf';
  }
  throw new Error(`Unsupported archive export format: ${value}`);
}

function operatorConsoleArchiveMediaUrl(mediaId: string, runtimeBindingId: string): string {
  const query = new URLSearchParams({ runtimeBindingId, disposition: 'inline' });
  return `/api/v1/chat/archive/media/${encodeURIComponent(mediaId)}/download?${query.toString()}`;
}
