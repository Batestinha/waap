import { directoryAssignments, type DirectorySection } from '../pluginRuntime/communityDirectory';
import { readTranscriptMessageMarks, readTranscriptPollVotes, starredPageSize, type StarCursor } from '../chatState/messageMarkerReads';
import { readRuntimeAccountIdentityMatcher } from '../identity/identityAddressService';
import { pollStateAt } from '../chatArchive/chatArchiveObjectState';
import type { OperatorPollCard } from '../chatArchive/chatArchiveExportService';
import { chatArchiveMessageTypeLabel } from '../chatArchive/chatArchiveService';
import { operatorAlbumEchoRequests, operatorEchoRequests } from '../outbox/operatorMessageEcho';
import { archiveMessageKey } from '../chatArchive/chatArchiveMessageKey';
import { pendingMessageRetentionMs, previewOperatorMessage, type OperatorPendingMessage } from './operatorPendingMessage';
import { archiveAvatarToken } from '../chatArchive/archiveAvatarChoice';
import { canEditArchivedMessage, canForwardArchivedMessage, isArchivedMessageRevoked, pairedMessageAction, readMessageActionState } from '../chatState/messageActionState';
import { parseSerializedWhatsAppMessageId, serializeWhatsAppMessageKey } from '../transport/messageIds';
import { chatEventId } from '../chatEvents/chatEvents';
import { chatEventSchema, publicChatEventId } from '../chatEvents/chatEventContract';
import { syncedRoster } from '../pluginRuntime/runtime/syncedRosterFallback';
import { InboxContactBlocks, readInboxOrganization } from './inboxOrganization';
import { chatAddresses } from '../chatState/chatAddresses';
import { sharedUnread, readOpeningUnread, readInboxAccountFacts, readInboxListState, transcriptDelivery } from '../chatState/chatStateReads';
import { panelTask } from './chatSurfacesContract';
import { consoleExtensionId } from '../../../packages/plugin-sdk/src/console-extensions';
import { consoleExtensions } from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';
import { BotDirectory } from './botDirectory';
import { PluginInstallationExtensions } from './pluginInstallationExtensions';
import { chatSurfaceTarget, chatSurfaceDetailQuery, chatSurfaceDraftRequest, chatSurfaceDraftTarget, chatToolContexts, discoverChatSurfaces, enabledByProfile, validateChatDraftInput, type SurfaceContext } from './chatSurfaceDiscovery';
import { pluginExtensionPath } from './pluginPackagePages';
import { pluginSettingsPath } from './pluginSettingsLayout';
import type { ChatSurfaces, ChatSurfaceSettingsSection } from './chatSurfacesContract';
import type { ChatComposerOptions, ConsoleToolContext } from '../../../packages/plugin-sdk/src/operator-console-tools';
import { assignChatProfile, moveOperationalRoute } from '../governance/crews/chatAssignments';
import { pluginHistoricalRelationships } from './pluginHistoricalRelationships';
import { chatComposerDraftResultSchema, chatComposerOptionsSchema, chatSettingsSummarySchema, consoleExtensionTargetSchema } from '../../../packages/plugin-sdk/src/console-extensions';
import { missingExtensionUnit, settingsUnit, resolveSettingsPanel, pluginExtensionTargets, resolvePluginExtensionInvocation } from './pluginExtensionContext';
import { retryLanguageRevision, rollbackLanguageRevision, scheduleLanguageRevisions } from '../i18n/languagePackRevisions';
import { createJobQueue as createLanguageJobQueue } from '../jobs/queue';
import { StatisticsService } from '../statistics/service';
import { compatibilityIncidents, compatibilityStatus, fixtureGroupName, REPORT_KEY, reportSchema, TARGET_KEY, targetSchema, type Target } from '../webCompatibility/report';
import { PLUGIN_CORE_API_VERSION } from '../pluginRuntime/coreApiVersion';
import { deploymentBindingRoles } from '../integrations/deploymentIntegrations';
import { archiveLineage, archiveView, lineageBindings } from '../chatArchive/chatArchiveLineage';
import { pluginDeploymentConfig } from '../pluginRuntime/runtime/pluginDeploymentConfig';
import { recentComposerStickers } from './recentComposerStickers';
import { cleanupOperatorAttachments } from './operatorAttachmentStore';
import { operatorGroupJoinSchema } from './whatsappOperations';
import { isDeepStrictEqual } from 'node:util';
import { existingFormReply, formStates, formSubmissionKey, readFormParent } from '../whatsappControls/formReply';
import { checkedFormAnswers } from '../whatsappControls/nativeContent';
import { composerMethod, requireNativeOperation } from '../whatsappControls/nativeCapabilityCatalog';
import { nativeAccountOperation, nativeAccountReadOperations } from '../whatsappControls/accountOperations';
import { executeNativeOnce } from './nativeOperationReceipt';
import { chatPresenceTarget, composerPresenceKind, operatorSendSchema, operatorChatIdSchema, operatorTargetSchema, chatOperationSchema, contactOperationSchema } from './whatsappOperations';
import { openOperatorAttachment, operatorAttachmentResponse, storeOperatorAttachment } from './operatorAttachmentStore';
import type { Readable } from 'node:stream';
import { archivedStickerActionLabel, archivedStickerPackActionLabel } from '../chatArchive/archivedStickerSend';
import { MAX_EMBEDDED_AVATAR_DATA_URL_CHARS } from '../chatArchive/chatArchiveExportService';
import { chatArchiveNoticeTemplateSchema } from '../chatArchive/chatArchiveNoticeTemplate';
import { browserArchivePage } from '../chatArchive/chatArchiveBrowserPage';
import { archiveOwnedMessages } from '../chatArchive/chatArchiveOwnership';
import { TemplateMentionDirectory } from './templateMentionDirectory';
import type { PluginConsoleOperationDeclaration } from '../../../packages/plugin-sdk/src/console-operations';
import { executePluginConsoleOperation } from '../pluginRuntime/runtime/pluginConsoleOperations';
import { readPluginStoredMedia } from '../pluginRuntime/runtime/pluginMediaStore';
import { stagedPluginInlineImage } from './pluginInlineImage';
import { FavoriteStickerImages, favoriteStickerId, readArchivedSticker } from './favoriteStickerImages';
import { UnitResolver } from '../governance/units/unitResolver';
import { createPluginConsoleContext } from './pluginConsoleContext';
import { validatePluginConfigurationMetadata } from '../../../packages/plugin-sdk/src/configuration';
import { unitTimezoneSchema } from '../governance/scopes/unitClock';
import type { Dirent } from 'node:fs';
import { existsSync } from 'node:fs';
import { AccountProfilePictureService } from './accountProfilePicture';
import {
  readdir,
  stat
} from 'node:fs/promises';
import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto';
import path from 'node:path';
import { readEnvMap } from './envFile';
import {
  ChatContext as PrismaChatContext,
  EnrollmentStatus,
  KnownAccessPlane,
  KnownAccessSourceKind,
  OutboxStatus,
  Prisma,
  BotProfileKind,
  type PrismaClient
} from '@prisma/client';
import { createKeyedResultCache } from './keyedResultCache';
import { composerDraftTargetSchema, composerDraftWriteSchema, expireComposerDrafts,
  readComposerDraft, readComposerDraftMarks, writeComposerDraft } from './operatorComposerDrafts';
import { loadVerifiedInstallation } from './consolePluginSource';
import { z, ZodError } from 'zod';
import { MessageAttachmentStore, messageSlotAttachmentSchema } from '../delivery/messageAttachmentStore';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';
import { prisma } from '../db/prisma';
import { commandOperationId } from '../../adminBot/router/commandOperations';
import { effectiveInteractionPolicy } from '../../adminBot/router/commandMetadata';
import { CommandRouter } from '../../adminBot/router/commandRouter';
import { CommandGuard } from '../../adminBot/router/commandGuard';
import { registerHelpCommand } from '../../adminBot/router/help';
import { isCommandEligibleForNewcomerGuide, registeredCommandName } from '../../adminBot/router/scopeGuide';
import { FlowEngine } from '../../adminBot/flows/flowEngine';
import { usableUnitWhere } from '../governance/units/sharedProfiles';
import { AccountManager, type AccessPlaneFilter, type KnownTypeFilter } from '../governance/accounts/accountManager';
import { GroupManager } from '../governance/groups/groupManager';
import { ScopeManager, ScopeRenameGlobalScopeError } from '../governance/scopes/scopeManager';
import {
  ScopeDuplicationGlobalSourceError,
  ScopeDuplicationRateLimitError,
  ScopeDuplicationService,
  ScopeDuplicationSourceNotFoundError
} from '../governance/scopes/scopeDuplicationService';
import { AuditService } from '../audit';
import { OpsService } from '../operations';
import { OutboxService, type OutboxPayload } from '../outbox/outboxService';
import {
  createOutboxDeliveryQueue,
  createOutboxWakeCallback
} from '../outbox/outboxDeliveryQueue';
import { PluginManager } from '../pluginRuntime/manager/pluginManager';
import { registerSubscriptions } from '../../adminBot/commands/subscriptions';
import { registerChatArchiveCommands } from '../../adminBot/commands/chatArchiveCommands';
import { pluginLoadPolicyFromConfig, pluginManagerOptionsFromConfig } from '../pluginRuntime/manager/pluginConfig';
import { PluginRuntimeLoader } from '../pluginRuntime/manager/pluginRuntimeLoader';
import { BUNDLED_PLUGINS, BUNDLED_PLUGIN_SOURCES } from '../pluginRuntime/registry';
import type { BotPlugin, PluginCommandContext } from '../pluginRuntime/types';
import { collectInstalledLanguageCatalogs } from '../i18n/sourceCatalogs';
import { PACK_TRANSLATION_TASK, RoutedTranslationProvider } from '../i18n/routedTranslation';
import {
  I18nService,
  generateLanguagePack,
  normalizeLocale,
  readLanguagePackDirectory,
} from '../i18n';
import type {
  GenerateLanguagePackTranslationOptions,
  LanguagePackGenerationResult,
  LanguagePackPlaceholderMode,
  LanguagePackSubject,
  LocalePreferenceSubjectKind,
  MessageCatalog,
  ObsoleteKeyStrategy
} from '../i18n';
import { BotSettingsService } from '../settings';
import {
  ChatArchiveAccessService,
  ChatArchiveExportService,
  ChatArchiveService,
  LocalChatArchiveMediaStore,
  isSafeInlineArchiveMediaMimeType,
  normalizedArchiveMediaMimeType,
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
import { AssistantPersonalityService } from './assistantPersonalityService';
import { aiRoutingPreview } from './aiRoutingPreview';
import { profileLanguageAccount } from '../i18n/profileLanguage';
import { usageTotals } from '../nlAssistant/aiBudget';
import { monthlyLimitReached } from '../nlAssistant/aiRouting';
import { AssistantAccountsService } from './assistantAccountsService';
import { logger } from '../logging/logger';
import { requireReviewedUpdates } from './pluginUpdates';
import { PluginStoreService } from './pluginStoreService';
import { OPERATOR_CONSOLE_ACTIONS, operatorConsoleActionsByCommand } from './actionDefinitions';
import { ScopeTransferConsole } from './scopeTransferConsole';
import { crewNameSchema, CrewRegistry, CREW_DUTIES, readCrews, crewRoleOf, type Crew, type CrewDuty } from '../governance/crews/crewRegistry';
import { crewChatOverview, setChatStandsAside } from '../governance/units/crewChatProfiles';
import { changePersonProfiles, crewPersonOverview } from '../governance/units/crewPersonProfiles';
import { profileUsage } from '../governance/units/profileUsage';
import { crewUnits } from '../governance/units/crewUnits';
import { crewChats, unitDetail } from '../governance/units/crewConsole';
import { unitIndex, unitMenu } from './unitInbox';
import { INBOX_MAX_PAGE_SIZE } from './crewInboxContract';
import { crewInbox, type InboxArchive } from '../governance/units/crewInbox';
import { chatServing } from '../governance/units/chatServing';
import { createdChatId, setChatFixture } from '../governance/units/chatFixtures';
import type { TransportAdapter } from '../transport/transportTypes';
import { topomareOperatorConsoleOwner } from './auth';
import { WHATSAPP_CONNECTION_PROVIDER_ID } from './whatsappConnection';
import { federatedAccountWhere } from '../identity/federatedSubjectLink';
import { LOCAL_OPERATOR_CONSOLE_OWNER, type OperatorConsoleOwner } from './authProvider';
import { withAssistantAcknowledgement, type MachineCommand } from './machineCommand';
import { WABP_CONSOLE_CANONICAL_ORIGIN } from './config';
import {
  NATIVE_CONTROL_CATALOG,
  nativeControlById,
  parseNativeControlValue
} from '../whatsappControls/nativeControls';
import { createPluginDatabaseRegistry } from '../pluginRuntime/runtime/pluginDatabase';
import { migrateOfficialPluginIds } from '../pluginRuntime/manager/officialPluginIdMigration';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../transport/transportFileLoader';
import {
  NativeControlOperationRunner,
  nativeControlOperationId,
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
  'WaMessageMedia',
  'OperatorComposerDraft'
] as const;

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
  kind: z.enum(['GLOBAL', 'PROFILE', 'GROUP', 'IDENTITY']),
  subjectId: z.string().min(1)
});

const languagePlaceholderModeSchema = z.enum(['empty', 'source', 'todo']);
const languageObsoleteKeyStrategySchema = z.enum(['keep', 'prune', 'file']);

const optionalProfileIdSchema = z.object({
  profileId: z.string().min(1).optional()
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
  perspective: z.literal('account').optional(),
  order: z.enum(['asc', 'desc']).optional(),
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
const chatArchiveViewInputSchema = z.object({
  perspective: z.literal('account').optional(),
  viewerBindingId: requiredRuntimeBindingIdSchema.optional(),
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam,
  query: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  order: z.enum(['asc', 'desc']).optional(),
  locale: z.enum(['en', 'pt-PT']).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  cursor: optionalArchiveQueryParam,
  mediaOnly: z.preprocess(value => value === 'true' ? true : value, z.literal(true).optional()),
  includeMediaTotal: z.preprocess(value => value === 'true' ? true : value, z.literal(true).optional()),
  deferredMedia: z.preprocess(value => value === 'true' ? true : value, z.literal(true).optional()),
  messageId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/u).optional(),
  includeTimelineEvents: z.preprocess(value => value === 'true' ? true : value, z.literal(true).optional()),
  knownRevision: z.string().regex(/^[a-f0-9]{64}$/u).optional(), snapshot: z.string().datetime().optional()
}).strict();
const chatArchiveDeliveryInputSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  viewerBindingId: requiredRuntimeBindingIdSchema.optional(),
  perspective: z.literal('account').optional(),
  chatId: requiredArchiveQueryParam,
  avatars: z.literal(true).optional(),
  includeMarks: z.literal(true).optional(),
  messageIds: z.array(z.string().min(1).max(160)).min(1).max(200)
}).strict();
const archiveMessageReadContextSchema = z.object({
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  viewerBindingId: requiredRuntimeBindingIdSchema.optional(),
  perspective: z.literal('account').optional(),
  chatId: operatorChatIdSchema.optional()
}).strict();
const starCursorSchema = z.object({
  observedAt: z.string().datetime(),
  chatId: operatorChatIdSchema,
  stanzaId: z.string().min(1).max(160),
  fromMe: z.boolean()
}).strict();

function operatorArchiveDeleteId(binding: string, chatId: string, waMsgId: string) {
  const stanza = parseSerializedWhatsAppMessageId(waMsgId)?.stanzaId ?? waMsgId;
  const chat = chatId.replace(/@c\.us$/u, '@s.whatsapp.net');
  return 'operator-archive-delete-' + createHash('sha256').update(JSON.stringify([binding, chat, stanza])).digest('hex');
}

function decodeMessageSearchCursor(value: string | undefined) {
  if (!value) return;
  try {
    const date = z.string().datetime().transform(value => new Date(value));
    return z.object({ at: date, id: z.string().min(1).max(200), snapshot: date }).strict()
      .parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw httpError(400, 'Invalid message search cursor.');
  }
}

function decodeStarCursor(value: string | undefined): StarCursor | undefined {
  if (!value) return;
  try {
    return starCursorSchema.parse(JSON.parse(Buffer.from(value, 'base64url').toString('utf8')));
  } catch {
    throw httpError(400, 'Invalid starred messages cursor.');
  }
}

const chatArchiveLocationInputSchema = z.object({
  perspective: z.literal('account').optional(),
  viewerBindingId: requiredRuntimeBindingIdSchema.optional(),
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam, messageId: z.string().min(1).max(160),
  order: z.enum(['asc', 'desc']).optional(), pageSize: z.coerce.number().int().min(1).max(100).optional() }).strict();
const chatArchivePageLocationInputSchema = z.object({
  perspective: z.literal('account').optional(),
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  chatId: requiredArchiveQueryParam,
  section: z.enum(['messages', 'media']),
  page: z.coerce.number().int().min(1).max(1_000_000),
  query: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  order: z.enum(['asc', 'desc']).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  snapshot: z.string().datetime().optional()
}).strict();
const chatArchiveChatsInputSchema = z.object({
  perspective: z.literal('account').optional(),
  includeGroupSummaries: optionalBooleanQueryParam,
  chatId: optionalArchiveQueryParam,
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  query: optionalArchiveQueryParam,
  since: optionalArchiveQueryParam,
  until: optionalArchiveQueryParam,
  status: z.enum(['all', 'active', 'retired']).optional(),
  pageSize: z.coerce.number().int().min(1).max(100).optional(),
  cursor: optionalArchiveQueryParam
}).strict();
const chatArchiveMessageDetailInputSchema = z.object({
  perspective: z.literal('account').optional(),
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
  perspective: z.literal('account').optional(),
  query: optionalArchiveQueryParam,
  locale: z.enum(['en', 'pt-PT']).optional(),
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
const pluginStagedImageParamsSchema = z.object({
  pluginId: z.string().regex(/^[a-z0-9][a-z0-9.-]{0,120}$/),
  mediaId: z.string().min(1).max(64),
  runtimeBindingId: requiredRuntimeBindingIdSchema
});
const chatArchiveMediaParamsSchema = z.object({
  perspective: z.literal('account').optional(),
  mediaId: z.string().trim().min(1),
  runtimeBindingId: requiredRuntimeBindingIdSchema,
  disposition: z.preprocess(firstQueryValue, z.enum(['inline', 'attachment']).optional()).optional()
}).strict();

type ChatArchiveBrowseInput = z.infer<typeof chatArchiveBrowseInputSchema>;
type ChatArchiveMessagesInput = z.infer<typeof chatArchiveMessagesInputSchema>;
type ChatArchiveMessageDetailInput = z.infer<typeof chatArchiveMessageDetailInputSchema>;
type ChatArchiveDeleteInput = z.infer<typeof chatArchiveDeleteInputSchema>;
type ChatArchiveExportInput = z.infer<typeof chatArchiveExportInputSchema>;
type ChatArchiveMediaParams = z.infer<typeof chatArchiveMediaParamsSchema>;

const actionSchemas = {
  groupStatus: z.object({ chatId: groupChatIdSchema }),
  groupNewScope: z.object({ kind: z.nativeEnum(BotProfileKind), name: z.string().trim().min(1), memberCollection: z.boolean().optional() }),
  groupScopeLink: z.object({ profileId: z.string().min(1), chatId: groupChatIdSchema }),
  groupChat: z.object({ chatId: groupChatIdSchema }),
  crewCreate: z.object({ employerBindingId: z.string().trim().min(1), name: crewNameSchema.optional() }),
  crewRename: z.object({ crewId: z.string().trim().min(1), name: crewNameSchema }),
  crewWorker: z.object({ specialties: z.record(z.string(), z.string().min(1)).optional(), expected: z.string().optional(), crewId: z.string().trim().min(1), workerBindingId: z.string().trim().min(1),
    duties: z.array(z.enum(CREW_DUTIES as unknown as [CrewDuty, ...CrewDuty[]])).max(10).optional() }),
  crewWorkerDuties: z.object({ crewId: z.string().trim().min(1), workerBindingId: z.string().trim().min(1),
    duties: z.array(z.enum(CREW_DUTIES as unknown as [CrewDuty, ...CrewDuty[]])).max(10) }),
  crewWorkerReason: z.object({ crewId: z.string().trim().min(1), workerBindingId: z.string().trim().min(1), reason: z.string().trim().min(1) }),
  crewRemove: z.object({ crewId: z.string().trim().min(1), reason: z.string().trim().min(1) }),
  crewRoleDrain: z.object({ bindingId: z.string().trim().min(1), role: z.string().trim().regex(/^[a-z][a-z0-9-]{0,40}$/),
    drained: z.boolean(), reason: z.string().trim().min(1) }),
  crewChat: z.object({ bindingId: z.string().trim().min(1), chatId: groupChatIdSchema }),
  chatProfile: z.object({ bindingId: z.string().min(1), chatId: groupChatIdSchema, expectedProfileId: z.string().min(1).nullable(),
    profileId: z.string().min(1).nullable(), copyName: z.string().trim().min(1).max(120).optional() }),
  operationalRoute: z.object({ assignmentId: z.string().min(1), revision: z.number().int().positive(),
    routeKind: z.enum(['crew', 'solo']), routeId: z.string().min(1) }),
  crewChatStandAside: z.object({ bindingId: z.string().trim().min(1), chatId: groupChatIdSchema, standsAside: z.boolean() }),
  profileUsage: z.object({ botProfileId: z.string().trim().min(1) }),
  crewUnits: z.object({ crewId: z.string().trim().min(1) }),
  crewChats: z.object({ directory: z.boolean().optional(), savedBy: z.string().max(200).optional(), inboundTo: z.string().max(200).optional(),
    profileId: z.string().max(200).optional(), profileSource: z.enum(['direct', 'inherited']).optional(), crewId: z.string().trim().min(1), query: z.string().trim().max(120).optional(), peopleLimit: z.coerce.number().int().min(1).max(1000).optional() }),
  unitDetail: z.object({ crewId: z.string().trim().min(1), unitId: z.string().trim().min(1) }),
  crewInboxAvatars: z.object({ crewId: z.string().trim().min(1).max(200),
    chatIds: z.array(z.string().trim().min(1).max(200)).min(1).max(80) }).strict(),
  crewInbox: z.object({ managementUnit: z.string().min(1).max(256).optional(), crewId: z.string().trim().min(1), query: z.string().trim().max(120).optional(),
    filter: z.enum(['all', 'people', 'community', 'standalone', 'unread', 'favourites']).optional(), listKey: z.string().max(512).optional(), sort: z.enum(['recent', 'az', 'za', 'messages', 'size', 'oldest']).optional(),
    fixtures: z.enum(['production', 'fixture', 'both']).optional(), when: z.enum(['current', 'former', 'both']).optional(),
    state: z.enum(['left', 'removed', 'dismantled', 'unknown', 'ignored']).optional(),
    savedBy: z.string().max(200).optional(), inboundTo: z.string().max(200).optional(), profileId: z.string().max(200).optional(),
    profileSource: z.enum(['direct', 'inherited']).optional(), cursor: z.string().regex(/^o\d+$/).optional(),
    pageSize: z.coerce.number().int().min(1).max(INBOX_MAX_PAGE_SIZE).optional(), chatId: z.string().trim().max(200).optional(), unitId: z.string().trim().max(200).optional(),
    exclusiveBindingId: z.string().trim().min(1).max(200).optional(),
    focusBindingId: z.string().trim().min(1).max(200).optional() }),
  chatServing: z.object({ chatId: z.string().trim().min(3).max(200), bindingId: z.string().trim().min(1).optional() }),
  chatFixture: z.object({ chatId: groupChatIdSchema, mark: z.enum(['fixture', 'production', 'inherit']) }),
  crewPerson: z.object({ bindingId: z.string().trim().min(1), chatId: z.string().trim().min(3).max(200) }),
  crewPersonChange: z.object({ bindingId: z.string().trim().min(1), chatId: z.string().trim().min(3).max(200),
    change: z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('add'), botProfileId: z.string().trim().min(1) }),
      z.object({ kind: z.literal('remove'), botProfileId: z.string().trim().min(1) }),
      z.object({ kind: z.literal('forget-choices') }),
      z.object({ kind: z.literal('stand-aside') }),
      z.object({ kind: z.literal('resume') })
    ]) }),
  scopeTransferOverview: z.object({ unitId: z.string().trim().min(1), toBindingId: z.string().trim().min(1).optional() }),
  scopeTransferApply: z.object({ unitId: z.string().trim().min(1), toBindingId: z.string().trim().min(1), fingerprint: z.string().trim().min(1), reason: z.string().trim().min(1) }),
  scopeTransferJobs: z.object({ transferId: z.string().trim().min(1), drop: z.array(z.string().trim().min(1)).max(50).default([]) }),
  scopeTransferRollback: z.object({ transferId: z.string().trim().min(1), reason: z.string().trim().min(1) }),
  accountTarget: z.object({
    wid: z.string().trim().min(1),
    unitId: z.string().trim().min(1).optional(),
    groupId: z.string().trim().min(1).optional()
  }),
  accountList: z.object({
    mode: z.enum(['known-type', 'access-plane']).optional(),
    value: z.string().trim().min(1).optional(),
    unitId: z.string().trim().min(1).optional()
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
    confirm: z.boolean().optional(),
    generate: z.boolean().optional(),
    subjectKind: z.enum(['GLOBAL', 'PROFILE', 'GROUP', 'IDENTITY']),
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
    provider: z.enum(['openai', 'anthropic', 'google', 'openrouter', 'ollama']).optional(),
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
    profileId: z.string().trim().min(1)
  }),
  pluginConfig: z.object({
    pluginId: z.string().trim().min(1),
    profileId: z.string().trim().min(1),
    config: z.unknown().default({})
  }),
  pluginConfigUnset: z.object({
    pluginId: z.string().trim().min(1),
    profileId: z.string().trim().min(1),
    key: z.string().trim().min(1)
  }),
  pluginTrust: z.object({
    pluginId: z.string().trim().min(1),
    trustLevel: z.enum(['VERIFIED', 'LOCAL_DEV', 'UNSAFE'])
  }),
  pluginReload: z.object({ pluginId: z.string().trim().min(1).optional() }),
  scopeDelete: z.object({
    profileId: z.string().trim().min(1),
    confirm: z.boolean().optional()
  }),
  unitTimezone: z.object({
    profileId: z.string().trim().min(1),
    timezone: unitTimezoneSchema.nullable(),
    runtimeBindingId: z.string().trim().min(1).optional()
  }).strict(),
  scopeRename: z.object({
    profileId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    runtimeBindingId: z.string().trim().min(1).optional()
  }).strict(),
  scopeDuplicate: z.object({
    sourceProfileId: z.string().trim().min(1),
    name: z.string().trim().min(1),
    copyPlugins: z.boolean(),
    copyLanguage: z.boolean(),
    copyGroups: z.literal(false).default(false),
    copyAccess: z.literal(false).default(false),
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
  action: z.enum(['ignore', 'unignore', 'restore', 'markLeft']),
  displayName: z.string().trim().min(1).optional()
}).strict();

const groupScopeMutationSchema = groupManagementTargetSchema.extend({
  profileId: z.string().trim().min(1),
  displayName: z.string().trim().min(1).optional()
}).strict();

const groupCreateInputSchema = groupRuntimeInputSchema.extend({
  title: z.string().trim().min(1),
  participantWids: z.array(z.string().trim().min(1)).default([]),
  profileId: z.string().trim().min(1).optional(),
  autoSendInviteV4: z.boolean().optional(),
  /** 12-10, the waap fixture flag: the new group is a test group. */
  fixture: z.boolean().optional()
}).strict();

const communityCreateInputSchema = groupRuntimeInputSchema.extend({
  title: z.string().trim().min(1),
  description: z.string().trim().optional(),
  /** 12-10: the new community is a test community; its groups follow it. */
  fixture: z.boolean().optional()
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
  visibility: z.enum(['visible', 'hidden']).optional(),
  title: z.string().trim().min(1),
  creatorParticipantIdentityId: z.string().trim().min(1),
  participantWids: z.array(z.string().trim().min(1)).default([]),
  profileId: z.string().trim().min(1).optional()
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
  /** Topomare provider: the owner's Topomare user UUID (kept for existing callers). */
  operatorConsoleOwnerUserId?: string | undefined;
  /** The console owner; defaults from operatorConsoleOwnerUserId, the Topomare env, or the local owner. */
  operatorConsoleOwner?: OperatorConsoleOwner | undefined;
  identityAddresses?: Pick<IdentityAddressService, 'ensureIdentity' | 'resolveStableIdentity'> | undefined;
  nativeControlOperations?: NativeControlOperationService | undefined;
}

const RUNTIME_BRIDGE_LIVE_DETAIL_ACTION_TIMEOUT_MS = 12_000;
const MENU_CAPABILITIES_FRESH_MS = 30_000;
const MENU_CAPABILITIES_TIMEOUT_MS = 3_000;
const DURABLE_OPERATION_BRIDGE_RETRY_MS = 3_000;
const DURABLE_OPERATION_BRIDGE_RETRY_LIMIT = 100;
const DURABLE_NATIVE_CONTROL_IDS = new Set([
  'community.dismantle',
  'group.dismantle'
]);

export class OperatorConsoleOperationsService {
  readonly statistics: StatisticsService;
  async accountProfilePicture(accountId: string) {
    return new AccountProfilePictureService(this.db, new LocalChatArchiveMediaStore(this.config.MEDIA_STORAGE_DIR)).read(accountId);
  }
  private menuCapabilities?: Map<string, { at: number; value: Awaited<ReturnType<OperatorConsoleOperationsService['operatorCapabilities']>> }>;
  private menuCapabilityReads?: Map<string, Promise<Awaited<ReturnType<OperatorConsoleOperationsService['operatorCapabilities']>>>>;
  private readonly groups: GroupManager;
  private readonly scopes: ScopeManager;
  private readonly accountManager: AccountManager;
  private readonly audit: AuditService;
  private readonly ops: OpsService;
  private readonly pluginStore: PluginStoreService;
  private readonly settings: BotSettingsService;
  readonly assistantAccounts: AssistantAccountsService;
  readonly botDirectory: BotDirectory;
  readonly installationExtensions: PluginInstallationExtensions;
  readonly assistantPersonality: AssistantPersonalityService;
  private readonly chatArchive: ChatArchiveService;
  private readonly chatArchiveAccess: ChatArchiveAccessService;
  private readonly chatArchiveExporter: ChatArchiveExportService;
  private readonly runtimeConfig: RuntimeConfigService;
  private readonly identityAddresses: Pick<IdentityAddressService, 'ensureIdentity' | 'resolveStableIdentity'>;
  private readonly operatorConsoleOwner: OperatorConsoleOwner;
  private readonly operatorConsoleActorWid: string;
  private readonly nativeControlOperations: NativeControlOperationService;
  private readonly inboxContactBlocks = new InboxContactBlocks();
  private readonly favoriteStickerImages = new FavoriteStickerImages();
  private readonly crewInboxCounts = createKeyedResultCache<Map<string, number>>({
    ttlMs: 30_000, maxEntries: 32, staleWhileRevalidate: false
  });
  private readonly crewArchiveReaders = createKeyedResultCache<ChatArchiveService>({
    ttlMs: 30_000, maxEntries: 32, staleWhileRevalidate: false
  });
  private readonly migratedOfficialPluginRuntimeIds = new Set<string>();

  aiRoutingPreview(query: unknown) {
    return aiRoutingPreview(this.db, query);
  }

  async webCompatibilityIncidents() {
    const row = await this.db.botSetting.findUnique({ where: { key: REPORT_KEY } });
    return compatibilityIncidents(row ? reportSchema.parse(row.valueJson) : null);
  }

  async webCompatibilityStatus() {
    const row = await this.db.botSetting.findUnique({ where: { key: REPORT_KEY } });
    return compatibilityStatus(row ? reportSchema.parse(row.valueJson) : null, {
      coreApiVersion: PLUGIN_CORE_API_VERSION, revision: process.env.WABP_RELEASE_SOURCE_COMMIT || null,
      consoleRevision: process.env.WABP_CONSOLE_RELEASE_REVISION?.trim() || null,
      consoleImage: process.env.WABP_CONSOLE_RELEASE_IMAGE?.trim() || process.env.WABP_OPERATOR_CONSOLE_IMAGE || null
    });
  }

  private async compatibilityTargetChoices(targets: Target[], db: Pick<PrismaClient, 'groupRegistry'>) {
    return Promise.all(targets.map(async target => {
      if (!target.groupName || target.groupChatId) return target;
      const matches = await db.groupRegistry.findMany({
        where: { binding: { whatsAppSessionId: target.sessionId }, displayName: target.groupName },
        select: { chatId: true, displayName: true }, orderBy: { chatId: 'asc' }
      });
      return { ...target, matches };
    }));
  }

  async webCompatibilityTarget(): Promise<{ targets: Target[] }> {
    const row = await this.db.botSetting.findUnique({ where: { key: TARGET_KEY } });
    return { targets: await this.compatibilityTargetChoices(targetSchema.array().parse(row?.valueJson ?? []), this.db) };
  }

  async selectWebCompatibilityTarget(input: unknown): Promise<{ targets: Target[] }> {
    const { sessionId, enabled, designated, groupName, groupChatId } = z.object({
      sessionId: z.string().min(1).max(128), enabled: z.boolean(), designated: z.boolean().optional(),
      groupName: fixtureGroupName.nullable().optional(), groupChatId: groupChatIdSchema.optional()
    }).strict().parse(input);
    return this.db.$transaction(async tx => {
      await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended('wabp-web-compatibility', 0))`;
      const row = await tx.botSetting.findUnique({ where: { key: TARGET_KEY } });
      const current = targetSchema.array().parse(row?.valueJson ?? []);
      const targets = current.filter(target => target.sessionId !== sessionId);
      if (enabled) {
        const binding = await tx.runtimeBinding.findFirst({ where: { whatsAppSessionId: sessionId }, select: {
          account: { select: { displayName: true } }, whatsAppSession: { select: { displayName: true } }
        } });
        if (!binding) throw httpError(409, 'Choose an account with a bot runtime for the private-probe checks.');
        const previous = current.find(target => target.sessionId === sessionId);
        const dedicated = designated ?? previous?.designated;
        const group = groupName === undefined ? previous?.groupName : groupName;
        if (groupChatId && (!group || !await tx.groupRegistry.findFirst({ where: {
          chatId: groupChatId, displayName: group, binding: { whatsAppSessionId: sessionId }
        }, select: { id: true } }))) throw httpError(409, 'Choose a matching group from this account.');
        targets.push({ sessionId, label: binding.account.displayName || binding.whatsAppSession.displayName || sessionId,
          ...(dedicated ? { designated: true } : {}), ...(group ? { groupName: group } : {}), ...(groupChatId ? { groupChatId } : {}) });
      }
      targets.sort((a, b) => a.sessionId.localeCompare(b.sessionId));
      const saved = await tx.botSetting.upsert({ where: { key: TARGET_KEY }, create: { key: TARGET_KEY, valueJson: targets }, update: { valueJson: targets } });
      return { targets: await this.compatibilityTargetChoices(targetSchema.array().parse(saved.valueJson), tx) };
    });
  }

  async webCompatibilityProbeReport(sessionId: string): Promise<unknown> {
    const binding = await this.db.runtimeBinding.findFirstOrThrow({ where: { whatsAppSessionId: sessionId }, select: { id: true } });
    return this.executeRuntimeBridgeActionForBinding('transport.privateProbes.status', { startIfIdle: true }, binding.id);
  }

  async configurationIncidents(): Promise<import('./types').OperatorConsoleOverviewIncident[]> {
    const [ai, packs] = await Promise.all([
      this.assistantAccounts.list(),
      this.db.languagePackInstallation.findMany({ where: { enabled: true }, select: {
        id: true, locale: true, scopeKind: true, subjectId: true, refreshConflictsJson: true,
        revisions: { orderBy: { createdAt: 'desc' }, take: 1, select: { state: true } }
      } })
    ]);
    const result: import('./types').OperatorConsoleOverviewIncident[] = [];
    for (const account of [{ ...ai.budget.installation, id: 'installation', label: 'All AI accounts' },
      ...ai.accounts.filter(a => a.enabled)]) {
      if (monthlyLimitReached(account, usageTotals(account.usage))) result.push({
        id: 'ai-limit-' + account.id + '-' + ai.budget.periodKey, domain: 'runtime', severity: 'warning',
        primaryLabel: account.label, referenceId: account.id, title: 'Monthly AI limit reached',
        detail: account.label + ' reached the monthly call or token limit.',
        actions: [{ kind: 'navigate', label: 'Review usage', path: '/ai?tab=usage', icon: 'eye' }]
      });
    }
    for (const pack of packs) {
      const failed = pack.revisions[0]?.state === 'failed';
      if (!failed && !(Array.isArray(pack.refreshConflictsJson) && pack.refreshConflictsJson.length)) continue;
      const path = pack.scopeKind === 'PROFILE'
        ? '/units/manage?scopeTab=language&profileId=' + encodeURIComponent(pack.subjectId) : '/units/manage';
      result.push({ id: 'translation-' + pack.id, domain: 'runtime', severity: 'warning',
        primaryLabel: pack.locale, referenceId: pack.id, title: failed ? 'Translation failed' : 'Review conflicting translations',
        detail: 'Some replies in ' + pack.locale + ' could not be updated.',
        actions: [{ kind: 'navigate', label: 'Review language', path, icon: 'eye' }] });
    }
    return result;
  }

  async assistantWorkflowHealth(): Promise<{ stalled: number; preparing: number; undeliveredProposals: number }> {
    const now = new Date();
    const rows = await this.db.workflowRun.findMany({ where: {
      source: 'assistant', status: { in: ['preparing', 'awaiting_approval'] },
      updatedAt: { lt: new Date(now.getTime() - 2 * 60_000) }
    }, select: { id: true, status: true, stateJson: true } });
    // A proposal nobody answered is over once its approval expires: the bot never resumes it, so it is not stalled.
    const expired = (state: unknown) =>
      Date.parse((state as { approvalExpiresAt?: string } | null)?.approvalExpiresAt ?? '') <= now.getTime();
    const proposals = rows.filter((row) => row.status === 'awaiting_approval' && !expired(row.stateJson));
    const delivered = proposals.length ? await this.db.flowPrompt.findMany({ where: {
      subjectType: 'AssistantTask', subjectId: { in: proposals.map((row) => row.id) },
      status: { in: ['OPEN', 'LOCKED'] }
    }, select: { subjectId: true } }) : [];
    const deliveredIds = new Set(delivered.map((prompt) => prompt.subjectId));
    const preparing = rows.filter((row) => row.status === 'preparing').length;
    const undeliveredProposals = proposals.filter((row) => !deliveredIds.has(row.id)).length;
    return { stalled: preparing + undeliveredProposals, preparing, undeliveredProposals };
  }

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly config: AppConfig = loadConfig(),
    private readonly repoRoot: string = process.cwd(),
    private readonly deps: OperatorConsoleOperationsServiceDeps = {}
  ) {
    this.statistics = new StatisticsService(db);
    this.assistantAccounts = new AssistantAccountsService(db, config, { discoverOnChange: true });
    this.botDirectory = new BotDirectory(db, config);
    this.installationExtensions = new PluginInstallationExtensions(db, config);
    this.assistantPersonality = new AssistantPersonalityService(db);
    this.groups = new GroupManager(db, new PrismaAuditLogger(db), config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.scopes = new ScopeManager(db, config.WHATSAPP_ACCOUNT_ID);
    this.accountManager = new AccountManager(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.audit = new AuditService(db);
    this.ops = new OpsService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.pluginStore = new PluginStoreService(db, config);
    this.settings = new BotSettingsService(db);
    this.chatArchive = new ChatArchiveService(db, config.WHATSAPP_ACCOUNT_ID, {
      mediaStore: new LocalChatArchiveMediaStore(config.MEDIA_STORAGE_DIR),
      runtimeBindingId: config.RUNTIME_BINDING_ID,
      lineage: () => archiveView(db, config.RUNTIME_BINDING_ID)
    });
    this.chatArchiveAccess = new ChatArchiveAccessService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.chatArchiveExporter = new ChatArchiveExportService(this.chatArchive, this.chatArchiveAccess);
    this.runtimeConfig = new RuntimeConfigService(db, config.WHATSAPP_ACCOUNT_ID, config.RUNTIME_BINDING_ID);
    this.identityAddresses = deps.identityAddresses ?? new IdentityAddressService(db);
    this.operatorConsoleOwner = resolveOperatorConsoleOwner(deps);
    this.operatorConsoleActorWid = this.operatorConsoleOwner.actorWid;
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

  private attachmentCleanupTimer:ReturnType<typeof setInterval>|undefined;
  startMaintenance() {
    if (this.attachmentCleanupTimer) return;
    this.statistics.start();
    const run = () => {
      void cleanupOperatorAttachments(this.db).catch(error => logger.warn({ error }, 'Operator attachment cleanup failed'));
      void expireComposerDrafts(this.db).catch(() => logger.warn('Operator composer draft cleanup failed'));
      void this.runAutomaticPluginUpdates().catch(error => logger.warn({ error }, 'Automatic plugin update check failed'));
    };
    run();
    this.attachmentCleanupTimer = setInterval(run, 60 * 60_000);
    this.attachmentCleanupTimer.unref();
  }
  async stopMaintenance() { clearInterval(this.attachmentCleanupTimer); this.attachmentCleanupTimer = undefined; await this.statistics.stop(); }

  private async runAutomaticPluginUpdates() {
    if (await this.pluginStore.updates.enabled()) {
      await this.pluginStore.updateAll('automatic', await this.ensureOperatorConsoleMachineActorIdentityId());
    }
  }

  async operatorContactAccessDetail(input:unknown) {
    const body=operatorTargetSchema.parse(input);
    const context=await this.runtimeContextFromBody(body);
    const person = await this.accountManagerForRuntime(context).contactAccessDetail(body.chatId,this.cachedContactTransport(context.whatsAppAccountId));
    if (!z.object({ identity: z.literal('true') }).safeParse(input).success) return person;
    const address = await this.identityAddresses.resolveStableIdentity(body.chatId);
    return { ...person, identityId: address?.identityId, knownType: person.strongestKnownType, accessPlane: person.accessPlanes[0] };
  }

  async operatorContacts(input: unknown) {
    const context = await this.runtimeContextFromBody(input);
    // Listing an address book must not resolve governance or refresh contacts per entry.
    const contacts = await this.db.whatsAppAccountContact.findMany({
      where: { whatsAppAccountId: context.whatsAppAccountId, active: true },
      select: { wid: true, displayName: true },
      orderBy: [{ displayName: 'asc' }, { wid: 'asc' }]
    });
    const matches = await new IdentityAddressService(this.db).resolvePersistedStableIdentities(contacts.map(contact => contact.wid), 'whatsmeow');
    const addresses = new Map(matches.map(match => [match.wid, match.resolution]));
    return { rows: contacts.map(contact => {
      const address = addresses.get(contact.wid);
      // Pass the identity service's aliases through unchanged; a contact it has not resolved is listed by its own wid.
      if (!address) return { ...contact, botContact: true, chatId: contact.wid, aliases: [contact.wid] };
      return { ...contact, botContact: true, chatId: address.deliveryChatId ?? contact.wid, aliases: address.aliases };
    }) };
  }

  async operatorJoinGroup(input:unknown,operatorPrincipalId:string) {
    const body=operatorGroupJoinSchema.parse(input);
    const context=await this.runtimeContextFromBody(body);
    await this.auditOperatorConsoleSystemAction('operator_console.group.join.requested',{runtimeBindingId:context.runtimeBindingId,operatorPrincipalId});
    return this.executeRuntimeBridgeActionForBinding('operator.groupJoin',{inviteLink:body.inviteLink},context.runtimeBindingId,{requireWhatsappReady:true});
  }

  private async operatorChatSettingsFacts(runtimeBindingId: string, chatId: string) {
    const aliases = chatId.endsWith('@g.us') ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(chatId) ?? [];
    const target = { bindingId: runtimeBindingId, chatId, aliases };
    const facts = (await readInboxListState(this.db, [target], true)).get(chatId);
    return { ...facts, blocked: this.inboxContactBlocks.blocked(runtimeBindingId, chatAddresses(target)) };
  }

  async operatorCapabilities(input: unknown, signal?: AbortSignal) {
    const body = operatorTargetSchema.extend({ includeChatState: z.literal('true').optional() }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    signal?.throwIfAborted();
    const snapshot=await this.executeRuntimeBridgeActionForBinding('operator.capabilities', { chatId: body.chatId }, context.runtimeBindingId,
      { signal }) as {
      nativeProviders?: Array<{ providerId: string; ready: boolean; methods: string[] }>;
      canSend: boolean;
      chatActions?: boolean;
      group?: { canDeleteMessages?: boolean; botIsMember?: boolean };
      chatControls?: Array<{ id: string }>;
      messageActions?: string[];
    };
    // The bot's one WhatsApp connection is whatsmeow: links stored for any other provider are ignored.
    const idle=(snapshot.nativeProviders??[]).filter(p=>!p.ready && p.providerId===WHATSAPP_CONNECTION_PROVIDER_ID).map(p=>p.providerId);
    const linked=idle.length?await this.db.whatsAppProviderLink.findMany({where:{whatsAppAccountId:context.whatsAppAccountId,providerId:{in:idle},status:'LINKED'},select:{providerId:true}}):[];
    const nativeMethods = [...new Set((snapshot.nativeProviders ?? []).filter(p=>p.ready || linked.some(l=>l.providerId===p.providerId)).flatMap(p=>p.methods))];
    const groupPin = (id: string) => id === 'message:pin-message' || id === 'message:unpin-message';
    const chatState = body.includeChatState ? await this.operatorChatSettingsFacts(context.runtimeBindingId, body.chatId) : undefined;
    const value = body.chatId.endsWith('@g.us') ? { ...snapshot, nativeMethods, chatState } : { ...snapshot, nativeMethods, chatState,
      chatControls: snapshot.chatControls?.filter(control => !groupPin(control.id)),
      messageActions: snapshot.messageActions?.filter(action => !groupPin(action))
    };
    signal?.throwIfAborted();
    const cache=this.menuCapabilities??=new Map();cache.set(`${context.runtimeBindingId}:${body.chatId}`,{at:Date.now(),value});
    if(cache.size>128)cache.delete(cache.keys().next().value!);
    return value;
  }

  private async capabilitiesForMessageMenu(target: { runtimeBindingId: string; chatId: string }) {
    const key = `${target.runtimeBindingId}:${target.chatId}`;
    const cached = this.menuCapabilities?.get(key);
    if (cached && Date.now() - cached.at <= MENU_CAPABILITIES_FRESH_MS) return cached.value;

    const reads = this.menuCapabilityReads ??= new Map();
    let read = reads.get(key);
    if (!read) {
      const controller = new AbortController();
      let timeout: ReturnType<typeof setTimeout>;
      const deadline = new Promise<never>((_, reject) => {
        timeout = setTimeout(() => {
          controller.abort();
          reject(controller.signal.reason);
        }, MENU_CAPABILITIES_TIMEOUT_MS);
      });
      read = Promise.race([this.operatorCapabilities(target, controller.signal), deadline])
        .catch(() => { throw httpError(503, 'Could not load message actions. Open the message menu to try again.'); })
        .finally(() => {
          clearTimeout(timeout);
          reads.delete(key);
        });
      reads.set(key, read);
    }

    if (cached) {
      void read.catch(() => undefined);
      return cached.value;
    }
    return read;
  }

  private async operatorArchivedMessage(runtimeBindingId: string, chatId: string, searchDocumentId?: string) {
    const context = await this.resolveRuntimeContext({ runtimeBindingId });
    if (!(await this.databaseStatus()).ok) {
      throw httpError(503, 'Chat archive storage is unavailable.');
    }

    const accountArchive = this.chatArchiveForRuntime(context, 'account');
    if (!searchDocumentId) {
      const { items } = await accountArchive.listMessagePage({ chatId, fromMe: true, userContentOnly: true, order: 'desc', pageSize: 1 });
      if (!items[0]) throw httpError(404, 'Archived message was not found.');
      searchDocumentId = items[0].searchDocumentId;
    }
    const exact = await accountArchive.getMessageDetail({ chatId, searchDocumentId, includeActivity: false });
    if (exact) return exact;

    if (chatId.endsWith('@g.us')) {
      // The crew transcript may show a different account's copy of this group message.
      const shared = await this.db.waMessageSearchDocument.findUnique({
        where: { id: searchDocumentId, chatId, redactedAt: null },
        select: { message: { select: { waMsgId: true } } }
      });
      const observed = shared && await this.findOperatorMessage(runtimeBindingId, chatId, shared.message.waMsgId, [chatId]);
      if (observed) {
        const detail = await accountArchive.getMessageDetail({ chatId, waMsgId: observed.waMsgId, includeActivity: false });
        if (detail) return detail;
      }
    }

    throw httpError(404, 'Archived message was not found.');
  }

  async operatorMessageMenu(input:unknown) {
    const body=operatorTargetSchema.extend({
      messageId:z.string().min(1).max(160).optional(),
      latestOwn:z.literal('true').optional(),
      crewId:z.string().min(1).max(160).optional(),
      panelLookups: z.string().max(6144).transform((value, ctx) => {
        try { return JSON.parse(value) as unknown; }
        catch { ctx.addIssue({ code: 'custom', message: 'Invalid message panel lookup.' }); return z.NEVER; }
      }).pipe(z.array(chatSurfaceDetailQuery.pick({ pluginId: true, sectionId: true, contextKey: true })).max(8)).optional()
    }).refine(value => Boolean(value.messageId) !== Boolean(value.latestOwn)).parse(input);
    const detail = await this.operatorArchivedMessage(body.runtimeBindingId, body.chatId, body.messageId);
    const capabilities = await this.capabilitiesForMessageMenu({ runtimeBindingId: body.runtimeBindingId, chatId: body.chatId });
    const supports = (action: string) => capabilities.messageActions?.includes(`message:${action}`) === true;
    const sender = detail.authorIdentity?.referenceWid || detail.authorWid;
    const senderName = detail.authorIdentity?.displayName || 'Unknown participant';
    const isGroup = body.chatId.endsWith('@g.us');
    const disappearing = detail.archiveDisappearing === true;
    const aliases = isGroup ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(body.chatId) ?? [];
    const state = await readMessageActionState(this.db, {
      runtimeBindingId: body.runtimeBindingId, addresses: chatAddresses({
        chatId: body.chatId, aliases: [detail.chatId, ...aliases]
      }), waMsgId: detail.waMsgId, fromMe: detail.fromMe, disappearing
    });
    const actions: Array<{ id: string; label: string; danger?: boolean; expectedState?: string | null }> = [];
    const message = { id: detail.searchDocumentId, providerMessageId: detail.waMsgId, chatId: detail.chatId,
      sender, senderName, text: detail.bodyText, fromMe: detail.fromMe, type: detail.messageType };
    const deleteLocal = { id: 'delete-local', label: 'Delete for me', danger: true };
    if (state.deleted || (detail.archiveDisposition ?? 'user_content') !== 'user_content') {
      if (!body.latestOwn && capabilities.chatActions) actions.push(deleteLocal);
      return { text: '', actions, message: { ...message, text: '' }, contentAvailable: false };
    }
    const edit = canEditArchivedMessage(detail, detail.bodyText) && supports('edit');
    if (body.latestOwn) {
      if (edit) actions.push({ id: 'edit', label: 'Edit message' });
      return { text: detail.bodyText, actions, message };
    }
    if (capabilities.canSend) actions.push({ id: 'reply', label: 'Reply' });
    if (sender && !detail.fromMe && isGroup) {
      if (capabilities.group?.botIsMember !== false) actions.push({ id: 'reply-private', label: 'Reply privately' });
      actions.push({ id: 'message-user', label: `Message ${senderName}` });
    }
    if (capabilities.chatActions) {
      actions.push({ id: 'react', label: 'React' });
      if (canForwardArchivedMessage(detail)) actions.push({ id: 'forward', label: 'Forward' });
      actions.push({ id: pairedMessageAction(state, 'star'), label: state.starred ? 'Unstar' : 'Star', expectedState: state.revisions.star });
    }
    const pin = pairedMessageAction(state, 'pin');
    if (isGroup && supports(pin)) actions.push({ id: pin, label: state.pinned ? 'Unpin' : 'Pin', expectedState: state.revisions.pin });
    const keep = pairedMessageAction(state, 'keep');
    if (disappearing && supports(keep)) actions.push({ id: keep, label: state.kept ? 'Stop keeping' : 'Keep', expectedState: state.revisions.keep });
    if (supports('reactions') && await this.db.waMessageReaction.findFirst({
      where: { runtimeBindingId: body.runtimeBindingId, targetWaMsgId: detail.waMsgId, removed: false, emoji: { not: '' } },
      select: { id: true }
    })) actions.push({ id: 'reactions', label: 'View reactions' });
    if (edit) actions.push({ id: 'edit', label: 'Edit message' });
    if (detail.fromMe && supports('info')) actions.push({ id: 'info', label: 'Delivery information' });
    if (isGroup && !detail.fromMe && capabilities.group?.botIsMember && capabilities.nativeMethods?.includes('operateNativeGroupSettings')) {
      const group = await this.db.groupRegistry.findUnique({
        where: { runtimeBindingId_chatId: { runtimeBindingId: body.runtimeBindingId, chatId: body.chatId } },
        select: { communityMetadata: { select: { isCommunity: true, isCommunityAnnounce: true, rawJson: true } } }
      });
      const metadata = group?.communityMetadata;
      if (metadata && !metadata.isCommunity && !metadata.isCommunityAnnounce && isRecord(metadata.rawJson) && metadata.rawJson.reportToAdminMode === true) {
        actions.push({ id: 'report-to-admins', label: 'Report to admins', danger: true });
      }
    }
    if (capabilities.chatActions) actions.push(deleteLocal);
    if (supports('delete-everyone') && (detail.fromMe || capabilities.group?.canDeleteMessages)) {
      actions.push({ id: 'delete-everyone', label: 'Delete for everyone', danger: true });
    }
    // readFormParent requires a private chat address when submitting a form response.
    if(!isGroup && detail.nativeContent?.kind==='form-offer' && !detail.fromMe && capabilities.canSend && capabilities.nativeMethods?.includes('sendNativePrompt')) {
      const states=await formStates(this.db,body.runtimeBindingId,detail.chatId,[detail.waMsgId]);
      if(!states.has(detail.waMsgId)) actions.push({id:'fill-form',label:'Fill in form'});
    }
    if(detail.nativeContent) actions.push({id:'native-content',label:detail.nativeContent.kind==='form-offer'?'View form':'View structured reply'});
    if (detail.payload?.kind === 'event' && !detail.payload.event.cancelled && capabilities.nativeMethods?.includes('sendNativeWebMessage')) {
      for (const id of detail.fromMe ? ['event.edit','event.cancel'] : ['event.rsvp']) actions.push({id,label:id});
    }
    const panels = await Promise.all((body.panelLookups ?? []).map(async lookup => {
      const result = await this.chatSurfaceDetail({
        ...lookup, runtimeBindingId: body.runtimeBindingId, chatId: body.chatId, messageId: detail.waMsgId
      }, true).catch(() => undefined);
      return result && 'rowId' in result && result.rowId ? { ...lookup, rowId: result.rowId } : null;
    }));
    let editOwner: { binding: string; providerId: string; text: string } | undefined;
    if (body.crewId && isGroup && !detail.fromMe && body.messageId) {
      const peer = await this.db.waMessageSearchDocument.findFirst({
        where: { chatId: body.chatId, redactedAt: null, fromMe: true,
          otherCopies: { some: { peerId: detail.waMessageId } } },
        select: { id: true, runtimeBindingId: true }
      });
      if (peer) {
        const { crew, employer } = await this.resolveCrewInbox(body.crewId);
        const members = [employer, ...(crew?.workers.map(w => w.bindingId) ?? [])];
        if (members.includes(body.runtimeBindingId) && members.includes(peer.runtimeBindingId)) {
          const binding = peer.runtimeBindingId;
          const own = await this.operatorArchivedMessage(binding, body.chatId, peer.id);
          if (own.fromMe && canEditArchivedMessage(own, own.bodyText) &&
              (await this.capabilitiesForMessageMenu({ runtimeBindingId: binding, chatId: body.chatId })).messageActions?.includes('message:edit')) {
            editOwner = { binding, providerId: own.waMsgId, text: own.bodyText };
            actions.push({ id: 'edit', label: 'Edit message' });
          }
        }
      }
    }
    return { text: detail.bodyText, actions, editOwner, nativeContent: detail.nativeContent, message, panels: panels.filter(Boolean) };
  }

  private async linkedIdentityIds(operatorPrincipalId: string): Promise<string[]> {
    // An external sign-in's account id links the operator to their WhatsApp identities; local accounts have none.
    if (operatorPrincipalId.startsWith('local:')) return [];
    const links = await this.db.federatedSubjectLink.findMany({
      where: { ...federatedAccountWhere(operatorPrincipalId), revokedAt: null },
      select: { identityId: true }
    });
    return [...new Set(links.map((link) => link.identityId))];
  }

  async operatorStickerSendOffer(input: unknown, operatorPrincipalId: string) {
    const body = z.object({
      runtimeBindingId: z.string().min(1),
      chatId: operatorChatIdSchema,
      messageId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/),
      locale: z.enum(['en', 'pt-PT']).optional()
    }).parse(input);
    const identityIds = await this.linkedIdentityIds(operatorPrincipalId);
    if (!identityIds.length) return { offered: false, label: archivedStickerActionLabel(body.locale) };
    const context = await this.runtimeContextFromBody(body);
    try {
      const result = await this.executeRuntimeBridgeActionForBinding('operator.archivedStickerOffer', {
        chatId: body.chatId, messageId: body.messageId, identityIds
      }, context.runtimeBindingId) as { offered?: boolean; actionId?: string };
      const actionId = result.actionId === 'send-sticker' || result.actionId === 'send-sticker-pack' ? result.actionId : undefined;
      const offered = Boolean(result.offered) && Boolean(actionId);
      const label = actionId === 'send-sticker-pack' ? archivedStickerPackActionLabel(body.locale) : archivedStickerActionLabel(body.locale);
      return { offered, label, ...(offered && actionId ? { actionId } : {}) };
    } catch {
      return { offered: false, label: archivedStickerActionLabel(body.locale) };
    }
  }

  async operatorStickerSend(input: unknown, operatorPrincipalId: string) {
    const body = z.object({
      runtimeBindingId: z.string().min(1),
      chatId: operatorChatIdSchema,
      messageId: z.string().regex(/^[A-Za-z0-9_-]{1,160}$/)
    }).strict().parse(input);
    const identityIds = await this.linkedIdentityIds(operatorPrincipalId);
    if (!identityIds.length) return { result: 'refused' as const };
    const context = await this.runtimeContextFromBody(body);
    const result = await this.executeRuntimeBridgeActionForBinding('operator.archivedStickerSend', {
      chatId: body.chatId, messageId: body.messageId, identityIds
    }, context.runtimeBindingId, { requireWhatsappReady: true });
    const parsed = z.object({ result: z.enum(['sent', 'already-sent', 'refused']) }).parse(result);
    return parsed;
  }

  async operatorQuickReplies(input: unknown) {
    const context = await this.runtimeContextFromBody(input);
    return this.executeRuntimeBridgeActionForBinding('operator.quickReplies', {}, context.runtimeBindingId);
  }

  async operatorRecentStickers(input: unknown, operatorPrincipalId: string) {
    const context = await this.runtimeContextFromBody(input);
    return recentComposerStickers(this.db, context, operatorPrincipalId);
  }

  async operatorFavoriteStickers(input: unknown) {
    const body = z.object({ runtimeBindingId: z.string().min(1), offset: z.coerce.number().int().min(0).default(0) }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const page = await this.executeRuntimeBridgeActionForBinding('operator.favoriteStickers', { offset: body.offset },
      context.runtimeBindingId, { requireWhatsappReady: true });
    this.favoriteStickerImages.observePage(context, body.offset, page);
    return page;
  }
  async operatorFavoriteStickerImage(input: unknown) {
    const body = z.object({ runtimeBindingId: z.string().min(1), stickerId: favoriteStickerId }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const archive = new LocalChatArchiveMediaStore(this.config.MEDIA_STORAGE_DIR);
    return this.favoriteStickerImages.get(context, body.stickerId, () => readArchivedSticker(this.db, archive, body.stickerId), () =>
      this.executeRuntimeBridgeActionForBinding('operator.favoriteStickerImage', { id: body.stickerId },
        context.runtimeBindingId, { requireWhatsappReady: true }));
  }
  async operatorFavoriteStickerAttachment(input:unknown) {
    const body=z.object({runtimeBindingId:z.string().min(1),stickerId:favoriteStickerId,durable:z.boolean().optional()}).parse(input);
    const image=await this.operatorFavoriteStickerImage(body);
    const {Readable}=await import('node:stream');
    return storeOperatorAttachment(this.db,body.runtimeBindingId,Readable.from(image.buffer),'favorite-sticker.webp',image.mimeType,false,true,body.durable === true);
  }

  async operatorContactAction(input:unknown,operatorPrincipalId:string) {
    const body = z.object({runtimeBindingId:z.string().min(1),chatId:operatorChatIdSchema,operation:contactOperationSchema,confirm:z.boolean().optional()}).strict().parse(input);
    const context = await this.runtimeContextFromBody(body);
    if(['block','unblock','remove'].includes(body.operation.kind) && body.confirm !== true)throw httpError(409,'Confirm this WhatsApp contact operation.');
    if(body.operation.kind !== 'inspect' && body.operation.kind !== 'business-catalog') await this.auditOperatorConsoleSystemAction('operator_console.contact.requested',{runtimeBindingId:context.runtimeBindingId,chatId:body.chatId,kind:body.operation.kind,operatorPrincipalId});
    const kind = body.operation.kind;
    const startedAt = performance.now();
    try {
      const result = await this.executeRuntimeBridgeActionForBinding('operator.contact', { chatId: body.chatId, operation: body.operation },
        context.runtimeBindingId, { requireWhatsappReady: true });
      if (result && typeof result === 'object' && 'blocked' in result && typeof result.blocked === 'boolean') {
        this.inboxContactBlocks.observeContact(context.runtimeBindingId, body.chatId, result.blocked, startedAt);
      }
      return result;
    } catch (error) {
      if (kind === 'block' || kind === 'unblock') {
        this.inboxContactBlocks.observeContact(context.runtimeBindingId, body.chatId, undefined, startedAt);
      }
      throw error;
    }
  }

  async operatorChatNotificationPreferences(owner: string, patch?: unknown) {
    const schema = z.object({ enabled: z.boolean(), sound: z.boolean(), hidePreview: z.boolean() }).strict();
    const defaults = { enabled: false, sound: false, hidePreview: false };
    const key = 'operator-console.chat-notifications.v1.' + createHash('sha256').update(owner).digest('hex');
    if (patch === undefined) {
      const row = await this.db.botSetting.findUnique({ where: { key }, select: { valueJson: true } });
      return schema.catch(defaults).parse(row?.valueJson);
    }
    const fields = schema.partial().parse(patch);
    const [row] = await this.db.$queryRaw<{ valueJson: unknown }[]>`
      INSERT INTO "BotSetting" AS current (key, "valueJson", "description", "updatedAt")
      VALUES (${key}, ${JSON.stringify({ ...defaults, ...fields })}::jsonb, 'Operator chat notifications', CURRENT_TIMESTAMP)
      ON CONFLICT (key) DO UPDATE SET
        "valueJson" = current."valueJson" || ${JSON.stringify(fields)}::jsonb, "updatedAt" = CURRENT_TIMESTAMP
      RETURNING "valueJson"`;
    return schema.parse(row?.valueJson);
  }

  private async authorizeChatPresence(input: unknown) {
    const target = chatPresenceTarget.strict().parse(input);
    const bindings = await this.crewInboxEventBindings(target.crewId);
    if (!bindings.includes(target.runtimeBindingId)) throw httpError(403, 'The sender is outside this crew.');
    return target;
  }

  async operatorComposerPresence(input: unknown) {
    const body = operatorTargetSchema.extend({ kind: composerPresenceKind }).strict().parse(input);
    const context = await this.runtimeContextFromBody(body);
    if (!body.chatId.endsWith('@g.us')) {
      const identity = await new IdentityAddressService(this.db).savedConversation(body.chatId);
      if (this.inboxContactBlocks.blocked(context.runtimeBindingId, identity.addresses)) return {};
    }
    await this.executeRuntimeBridgeActionForBinding('operator.composerPresence', { chatId: body.chatId, kind: body.kind },
      context.runtimeBindingId, { requireWhatsappReady: true, timeoutMs: 3000 }).catch(() => undefined);
    return {};
  }

  async operatorChatPresence(input: unknown, subscribe = false) {
    const { chatId, runtimeBindingId } = await this.authorizeChatPresence(input);
    if (subscribe && chatId.endsWith('@g.us')) throw httpError(400, 'Choose a private chat.');
    return await this.executeRuntimeBridgeActionForBinding(subscribe ? 'operator.presenceSubscribe' : 'operator.presenceRead',
      { chatId }, runtimeBindingId, { requireWhatsappReady: subscribe, timeoutMs: 3000 }).catch(() => undefined) ?? [];
  }

  async operatorOpeningUnread(input: unknown) {
    const { chatId, runtimeBindingId, crewId } = await this.authorizeChatPresence(input);
    const identity = chatId.endsWith('@g.us') ? undefined
      : await new IdentityAddressService(this.db).savedConversation(chatId);
    const target = { chatId, bindingId: runtimeBindingId, aliases: identity?.addresses ?? [] };
    const participants=chatId.endsWith('@g.us') ? await this.db.groupRegistry.findMany({
      where:{chatId,whatsAppDeparture:null,enrollmentStatus:'ENROLLED',runtimeBindingId:{in:await this.crewInboxEventBindings(crewId)}},
      select:{runtimeBindingId:true}
    }) : [];
    const combined=participants.length>1 ? (await sharedUnread(this.db,[{...target,readers:participants.map(g=>g.runtimeBindingId)}])).get(chatId) : undefined;
    const [single, roster] = await Promise.all([
      readOpeningUnread(this.db, target),
      chatId.endsWith('@g.us') ? syncedRoster(this.db, runtimeBindingId, chatId) : undefined
    ]);
    const identities = roster?.length ? await new IdentityAddressService(this.db).resolvePersistedStableIdentities(
      roster.slice(0, 20).map(member => member.wid), 'whatsmeow', { skipConflicts: true }
    ) : [];
    const members = [...new Set(identities.flatMap(match => match.resolution.displayName ? [match.resolution.displayName] : []))].slice(0, 4);
    const unread=combined ? {count:combined.count,marker:combined.marker} : single;
    if (!unread?.count) return { members, unread: null };
    const first = combined?.first ? {message:{waMsgId:combined.first}} : await this.db.waMessageSearchDocument.findFirst({
      where: { runtimeBindingId, chatId: { in: chatAddresses(target) }, timestamp: { gt: new Date(unread.marker) },
        fromMe: false, redactedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
        message: { archiveDisposition: 'user_content' } },
      orderBy: { timestamp: 'asc' }, select: { message: { select: { waMsgId: true } } }
    });
    if (!first) return { members, unread };
    const isGroup = chatId.endsWith('@g.us');
    const context = isGroup ? (await this.resolveCrewInbox(crewId)).context : await this.resolveRuntimeContext({ runtimeBindingId });
    const archive = this.chatArchiveForRuntime(context, isGroup ? undefined : 'account');
    const page = await archive.locateMessagePage({ chatId, messageId: first.message.waMsgId, order: 'desc', pageSize: 50 });
    return { members, unread: { ...unread, archiveBindingId: context.runtimeBindingId, page } };
  }

  async operatorIncomingNotice(input: unknown) {
    const query = chatEventSchema.pick({ chatId: true, bindingId: true }).extend({
      crewId: z.string().min(1), after: z.string().datetime()
    }).strict().parse(input);
    const { bindingId: runtimeBindingId, crewId } = query;
    const bindings = await this.crewInboxEventBindings(crewId);
    if (!bindings.includes(runtimeBindingId)) throw httpError(403, 'The sender is outside this crew.');
    const after = new Date(Math.max(Date.parse(query.after), Date.now() - 30_000));
    const directId = publicChatEventId.test(query.chatId) ? query.chatId : undefined;
    // The binding/disposition/timestamp index also bounds resolution of opaque hint IDs.
    const recent = await this.db.waMessage.findMany({
      where: { runtimeBindingId, archiveDisposition: 'user_content', timestamp: { gte: new Date(Math.floor(after.getTime() / 1000) * 1000) },
        ...(directId ? { chatId: directId } : {}), fromMe: false, searchDocument: { firstArchivedAt: { gte: after }, redactedAt: null } },
      orderBy: { timestamp: 'desc' }, take: directId ? 10 : 100,
      select: { chatId: true, waMsgId: true, authorWid: true, searchDocument: { select: { id: true, chat: { select: { displayName: true, group: { select: { displayName: true } } } } } } }
    });
    const heads = recent.filter(row => chatAddresses({ chatId: row.chatId, aliases: [] })
      .some(id => chatEventId(id) === query.chatId));
    const chatId = heads[0]?.chatId;
    if (!chatId) return [];
    const identity = chatId.endsWith('@g.us') ? undefined
      : await new IdentityAddressService(this.db).savedConversation(chatId);
    const facts = await readInboxListState(this.db, [{ chatId, bindingId: runtimeBindingId, aliases: identity?.addresses ?? [] }], false);
    if (facts.get(chatId)?.mutedUntil) return [];
    const { context } = await this.resolveCrewInbox(crewId);
    const archive = this.chatArchiveForRuntime(context);
    const isOwn = await readRuntimeAccountIdentityMatcher(this.db, bindings);
    const incoming = heads.filter(row => !row.authorWid || !isOwn(undefined, [row.authorWid]));
    const previews = await archive.inboxMessagePreviews(incoming.flatMap(row => row.searchDocument ? [row.searchDocument.id] : []));
    return previews.flatMap(({ searchDocumentId, ...preview }) => {
      const row = incoming.find(candidate => candidate.searchDocument?.id === searchDocumentId);
      if (!row?.searchDocument) return [];
      const chat = row.searchDocument.chat;
      const messageId = parseSerializedWhatsAppMessageId(row.waMsgId)?.stanzaId ?? row.waMsgId;
      return [{ chatId, aliases: identity?.addresses ?? [], messageId, runtimeBindingId,
        title: identity?.displayName || chat.displayName || chat.group?.displayName || chatId, preview }];
    });
  }

  async operatorChatAction(input:unknown,operatorPrincipalId:string) {
    const body = operatorTargetSchema.extend({operation:chatOperationSchema,confirm:z.boolean().optional(),requestId:z.string().uuid().optional()}).strict().parse(input);
    if (body.requestId && (body.operation.kind !== 'message' || ['info', 'reactions'].includes(body.operation.action))) {
      throw httpError(400, 'Request IDs are for message changes.');
    }
    if (body.operation.kind === 'message' && ['pin-message', 'unpin-message'].includes(body.operation.action) && !body.chatId.endsWith('@g.us')) {
      throw httpError(400, 'Message pinning is available only in group chats.');
    }
    if (['typing', 'recording', 'clear-presence'].includes(body.operation.kind)) {
      return this.operatorComposerPresence({ runtimeBindingId: body.runtimeBindingId, chatId: body.chatId, kind: body.operation.kind });
    }
    const context = await this.runtimeContextFromBody(body);
    if (body.operation.kind === 'approve-request') {
      if (!body.confirm) throw httpError(409, 'Confirm approval of this member.');
      const wid = body.operation.participantWid;
      const { plugins } = await discoverChatSurfaces(this.db, context, body.chatId);
      for (const { manifest, contexts } of plugins) {
        const tool = contexts.find(row => row.target === 'group');
        if (!tool) continue;
        for (const slot of manifest.operatorConsole.chatPanels ?? []) {
          if (slot.placement !== 'requests' || !slot.targets.includes('group')) continue;
          const state = manifest.operatorConsole.panels.find(panel => panel.id === slot.panelIds[0]);
          if (!state) throw httpError(409, 'Admission policy unavailable.');
          const identity = await new IdentityAddressService(this.db).findByWid(wid);
          const decision = await this.readChatContribution(manifest.pluginId, state.stateOperation, context, tool,
            { wid, ...(identity ? { identityId: identity.id } : {}) });
          if (!z.object({ allow: z.literal(true) }).safeParse(decision).success)
            throw httpError(409, 'This request is held by the admission policy.');
        }
      }
    }
    if((['clear','delete','reject-request','join-subgroup','approve-subgroup-suggestion','reject-subgroup-suggestion','suggest-existing-subgroup','suggest-new-subgroup','delete-chat-list'].includes(body.operation.kind) || body.operation.kind === 'message' && ['delete-local','delete-everyone','report-to-admins'].includes(body.operation.action)) && body.confirm !== true)throw httpError(409,'Confirm this WhatsApp conversation operation.');
    const intent = body.requestId ? { operatorPrincipalId, chatId: body.chatId, operation: { ...body.operation } } : undefined;
    let chatId = body.chatId;
    if (body.operation.kind === 'message') {
      const { runtimeBindingId } = context;
      const aliases = chatId.endsWith('@g.us') ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(chatId) ?? [];
      const addresses = chatAddresses({ chatId, aliases });
      const source = await this.findOperatorMessage(runtimeBindingId, chatId, body.operation.messageId, addresses);
      if (!source) throw httpError(404, 'The message is unavailable in this conversation.');
      if (body.operation.action === 'report-to-admins') {
        if (!chatId.endsWith('@g.us') || source.fromMe) throw httpError(400, 'Choose a received group message.');
        const detail = await this.chatArchiveForRuntime(context, 'account').getMessageDetail({
          chatId: source.chatId, waMsgId: source.waMsgId, includeActivity: false
        });
        if (!detail) throw httpError(404, 'The message is unavailable in this conversation.');
      }
      chatId = source.chatId;
      body.operation.messageId = source.waMsgId;
    }
    if (body.operation.kind !== 'inspect' && body.operation.kind !== 'inspect-settings' && body.operation.kind !== 'subgroup-suggestions' && body.operation.kind !== 'group-requests' && body.operation.kind !== 'past-members' && body.operation.kind !== 'chat-favorites' && body.operation.kind !== 'chat-lists') await this.auditOperatorConsoleSystemAction('operator_console.chat.requested',{runtimeBindingId:context.runtimeBindingId,chatId:body.chatId,kind:body.operation.kind,operatorPrincipalId});
    const run = async () => {
      const result = await this.executeRuntimeBridgeActionForBinding('operator.chat', { chatId, operation: body.operation },
        context.runtimeBindingId, { requireWhatsappReady: true });
      if (body.operation.kind === 'message' && body.operation.action.startsWith('delete-') && result !== false &&
          !(result && typeof result === 'object' && 'completed' in result && result.completed === false)) {
        await this.db.jobRecord.createMany({
          data: [{ id: operatorArchiveDeleteId(context.runtimeBindingId, body.chatId, body.operation.messageId),
            type: 'operator.archive.deleted-message.v1', status: 'COMPLETED', payloadJson: {} }], skipDuplicates: true
        });
      }
      return body.requestId && typeof result === 'boolean' ? { completed: result } : result;
    };
    if (body.operation.kind === 'inspect-settings') {
      const [detail, facts] = await Promise.all([run(), this.operatorChatSettingsFacts(context.runtimeBindingId, chatId)]);
      return { ...facts, ...(detail && typeof detail === 'object' ? detail : {}), unreadCount: facts.unreadCount, markedUnread: facts.markedUnread };
    }
    const verifyDestination = body.operation.kind === 'message' && body.operation.action === 'forward'
      ? this.forwardDestinationCheck(context, body.operation.destinationChatId!) : undefined;
    if (body.requestId) {
      return executeNativeOnce(this.db, context.runtimeBindingId, 'chat-action:' + body.requestId, intent,
        run, result => ({ completed: result !== false && !(result && typeof result === 'object' && 'completed' in result && result.completed === false), ...(result && typeof result === 'object' && 'state' in result && result.state === 'unknown'
          ? { state: 'unknown' } : {}) }), verifyDestination);
    }
    await verifyDestination?.();
    if (body.operation.kind === 'message' && body.operation.action === 'unfavorite-sticker') {
      const result = await run();
      this.favoriteStickerImages.observePage(context, 0, { items: [] });
      return result;
    }
    return run();
  }

  private forwardDestinationCheck(context: SelectedRuntimeContext, chatId: string) {
    return async () => {
      const { runtimeBindingId } = context;
      const forbidden = () => httpError(403, 'Choose a conversation this account can send to in its crew.');
      if (chatId.endsWith('@g.us')) {
        // GroupRegistry_runtimeBindingId_chatId_key and GroupCapabilitySnapshot_groupId_checkedAt_idx.
        const group = await this.db.groupRegistry.findUnique({
          where: { runtimeBindingId_chatId: { runtimeBindingId, chatId } },
          select: { whatsAppDeparture: true, enrollmentStatus: true, communityMetadata: { select: { isCommunity: true } },
            capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true, canSend: true } } }
        });
        if (!group || group.whatsAppDeparture || group.enrollmentStatus !== 'ENROLLED' || group.communityMetadata?.isCommunity ||
            group.capabilitySnapshots.some(snapshot => !snapshot.botIsMember || !snapshot.canSend)) throw forbidden();
      } else {
        const crew = crewRoleOf(await readCrews(this.db), runtimeBindingId)?.crew;
        const bindings = crew ? [crew.employerBindingId, ...crew.workers.map(worker => worker.bindingId)] : [runtimeBindingId];
        const addresses = chatAddresses({ chatId, aliases: await new IdentityAddressService(this.db).savedPrivateAddresses(chatId) ?? [] });
        if (this.inboxContactBlocks.blocked(runtimeBindingId, addresses)) throw forbidden();
        // WaChat_runtimeBindingId_chatId_key and WhatsAppAccountContact_whatsAppAccountId_wid_key.
        const seen = await this.db.waChat.findFirst({ where: { runtimeBindingId: { in: bindings }, chatId: { in: addresses }, context: 'PRIVATE' }, select: { id: true } });
        if (!seen) {
          const accounts = await this.db.runtimeBinding.findMany({ where: { id: { in: bindings } }, select: { whatsAppAccountId: true } });
          const saved = await this.db.whatsAppAccountContact.findFirst({
            where: { whatsAppAccountId: { in: accounts.map(account => account.whatsAppAccountId) }, wid: { in: addresses }, active: true },
            select: { id: true }
          });
          if (!saved) throw forbidden();
        }
      }
      await this.executeRuntimeBridgeActionForBinding('operator.canSend', { chatId }, runtimeBindingId, { requireWhatsappReady: true });
    };
  }

  async operatorAttachmentContent(input: unknown) {
    const body = z.object({ runtimeBindingId: z.string().min(1), attachmentId: z.string().uuid() }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const file = await openOperatorAttachment(this.db, context.runtimeBindingId, body.attachmentId);
    return { ...file, ...operatorAttachmentResponse(file.mimeType, file.filename) };
  }

  async operatorUpload(input:unknown,stream:Readable) {
    const body = z.object({runtimeBindingId:z.string().min(1),filename:z.string().min(1).max(255),mimeType:z.string().regex(/^[a-zA-Z0-9.+-]+\/[a-zA-Z0-9.+-]+$/),voice:z.enum(['true','false']).optional(),sticker:z.enum(['true','false']).optional(),durable:z.enum(['true','false']).optional()}).parse(input);
    const context = await this.runtimeContextFromBody(body);
    return storeOperatorAttachment(this.db,context.runtimeBindingId,stream,body.filename,body.mimeType,body.voice === 'true',body.sticker === 'true',body.durable === 'true');
  }

  async messageAttachments(input: unknown) {
    const body = z.object({
      runtimeBindingId: z.string().min(1),
      slotKey: z.string().min(1).max(400),
      profileId: z.string().min(1).max(160).optional()
    }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const store = new MessageAttachmentStore(this.db, context.whatsAppAccountId);
    return { attachments: await store.slot(body.slotKey, body.profileId ?? null) };
  }

  async saveMessageAttachments(input: unknown) {
    const body = z.object({
      runtimeBindingId: z.string().min(1),
      slotKey: z.string().min(1).max(400),
      profileId: z.string().min(1).max(160).nullable().optional(),
      attachments: z.array(messageSlotAttachmentSchema).max(30)
    }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const ids = [...new Set(body.attachments.flatMap(attachment => [attachment.mediaId, ...(attachment.packMediaIds ?? [])].filter((id): id is string => Boolean(id))))];
    if (ids.length) {
      const found = await this.db.operatorConsoleAttachment.count({
        where: { id: { in: ids }, runtimeBindingId: context.runtimeBindingId, sizeBytes: { gt: 0 }, expiresAt: { gt: new Date() } }
      });
      if (found !== ids.length) throw httpError(404, 'An attachment file expired or belongs to another account.');
    }
    const store = new MessageAttachmentStore(this.db, context.whatsAppAccountId);
    try {
      const attachments = await store.saveSlot(body.profileId ?? null, body.slotKey, body.attachments, context.runtimeBindingId);
      return { saved: true, attachments };
    } catch (error) {
      if (error instanceof ZodError) throw httpError(400, error.issues[0]?.message ?? 'This attachment cannot be saved.');
      throw error;
    }
  }

  async verifiedAccountApp(runtimeBindingId:string, refresh=false) {
    const {account}=await this.db.runtimeBinding.findUniqueOrThrow({where:{id:runtimeBindingId},select:{
      account:{select:{id:true,phoneNumber:true,wid:true,verifiedAppType:true,verifiedAppPhone:true,appTypeVerifiedAt:true}}
    }});
    const phone=(account.phoneNumber || account.wid?.split('@')[0] || '').replace(/[^0-9]/g,'');
    const cached=account.verifiedAppPhone===phone && account.appTypeVerifiedAt && ['business','personal'].includes(account.verifiedAppType??'');
    if (!refresh && cached) return {appType:account.verifiedAppType!,phone,verifiedAt:account.appTypeVerifiedAt};
    const unknown={appType:'unknown',phone,verifiedAt:null};
    const result=await this.executeRuntimeBridgeActionForBinding('operator.nativeAccount',{kind:'account.type'},runtimeBindingId,{requireWhatsappReady:true}).catch(()=>undefined);
    const evidence=z.object({appType:z.enum(['personal','business']),phone:z.string().regex(/^[0-9]{6,15}$/)}).safeParse(result);
    if(!evidence.success || evidence.data.phone!==phone) {
      if(refresh && cached) await this.db.whatsAppAccount.update({where:{id:account.id},data:{verifiedAppType:null,verifiedAppPhone:null,appTypeVerifiedAt:null}});
      return unknown;
    }
    const verifiedAt=new Date();
    await this.db.whatsAppAccount.update({where:{id:account.id},data:{verifiedAppType:evidence.data.appType,verifiedAppPhone:phone,appTypeVerifiedAt:verifiedAt}});
    return {appType:evidence.data.appType, phone,verifiedAt};
  }

  async operatorNativeAccount(input: unknown, principalId: string) {
    const body = z.object({runtimeBindingId:z.string().min(1), requestId:z.string().uuid(),
      operation:nativeAccountOperation}).strict().parse(input);
    const context = await this.runtimeContextFromBody(body);
    requireNativeOperation('account',body.operation.kind);
    const perform = () => this.executeRuntimeBridgeActionForBinding('operator.nativeAccount', body.operation,
      context.runtimeBindingId, {requireWhatsappReady:true});
    if (nativeAccountReadOperations.has(body.operation.kind)) return {result:await perform()};
    await this.auditOperatorConsoleSystemAction('operator_console.native_account.requested',
      {runtimeBindingId:context.runtimeBindingId, operation:body.operation.kind, operatorPrincipalId:principalId});
    return executeNativeOnce(this.db, context.runtimeBindingId, body.requestId, body.operation, perform, result => {
      if (result && typeof result==='object' && 'postId' in result && typeof result.postId==='string') return {postId:result.postId};
      return {requested:true};
    });
  }

  private async findOperatorMessage(runtimeBindingId: string, chatId: string, messageId: string, addresses: string[]) {
    const isGroup = chatId.endsWith('@g.us');
    const where = { runtimeBindingId, chatId: isGroup ? chatId : { in: addresses } };
    const select = { chatId: true, waMsgId: true, authorWid: true, fromMe: true } as const;
    const exact = await this.db.waMessage.findFirst({ where: { ...where, waMsgId: messageId }, select });
    if (exact) return exact;

    const key = parseSerializedWhatsAppMessageId(messageId);
    if (!key) return null;
    if (isGroup) {
      if (key.remoteChatId !== chatId) return null;
      const ids = [`true_${chatId}_${key.stanzaId}`, `false_${chatId}_${key.stanzaId}`];
      // Prisma's startsWith uses LIKE. Match the literal separator before the participant.
      const matches = await this.db.waMessage.findMany({
        where: { ...where, OR: [
          { waMsgId: { in: ids } },
          ...ids.map(id => ({ waMsgId: { startsWith: `${id}_`.replace(/[\\%_]/g, '\\$&') } }))
        ] }, select, take: 2
      });
      return matches.length === 1 ? matches[0]! : null;
    }
    if (!addresses.includes(key.remoteChatId)) return null;
    const ids = addresses.map(remoteChatId => serializeWhatsAppMessageKey({ ...key, remoteChatId })!);
    const matches = await this.db.waMessage.findMany({ where: { ...where, waMsgId: { in: ids } }, select, take: 2 });
    return matches.length === 1 ? matches[0]! : null;
  }

  async operatorSend(input:unknown,operatorPrincipalId:string) {
    const body = operatorSendSchema.parse(input);
    if (!body.chatId.endsWith('@g.us') && (('mentionAll' in body.content && body.content.mentionAll) ||
      (body.content.kind === 'album' && body.content.itemCaptions?.some(item => item.mentionAll)))) {
      throw httpError(400, 'All-members mentions require a group.');
    }
    if(body.content.kind==='album') {
      requireNativeOperation('message','album');
      const available=await this.db.operatorConsoleAttachment.count({where:{runtimeBindingId:body.runtimeBindingId,id:{in:body.content.attachmentIds},
        expiresAt:{gt:new Date()},sizeBytes:{gt:0,lte:8*1024*1024},mimeType:{in:['image/jpeg','image/png','video/mp4']}}});
      if(available!==body.content.attachmentIds.length) throw httpError(400,'Use available JPEG, PNG or MP4 attachments up to 8 MiB each.');
    }
    if(body.content.kind==='native-web-message') requireNativeOperation('web',body.content.operation.kind);
    if(body.content.kind==='native-prompt') {
      const account = body.content.prompt.kind === 'published-form' ? await this.verifiedAccountApp(body.runtimeBindingId) : {};
      requireNativeOperation('message', body.content.prompt.kind, account);
      if(body.chatId.endsWith('@g.us') && ['inline-form','published-form'].includes(body.content.prompt.kind)) throw httpError(400,'A private form recipient is required.');
    }
    const context = await this.runtimeContextFromBody(body);
    const native = body.content.kind === 'native-prompt' ? body.content.prompt.kind : body.content.kind;
    let supportsRequiredQuotes = false;
    if (['native-prompt','native-form-response','native-web-message','album'].includes(body.content.kind)) {
      const caps = await this.operatorCapabilities({runtimeBindingId:context.runtimeBindingId,chatId:body.chatId});
      if (!caps.canSend || !caps.nativeMethods.includes(composerMethod(body.content.kind === 'native-web-message' ? 'web':'message',native)))
        throw httpError(409,'This conversation has no available provider for this message.');
    }
    if (!['native-prompt','native-form-response','native-web-message','album'].includes(body.content.kind) ||
        ('quotedMessageId' in body.content && body.content.quotedMessageId)) {
      const admission = await this.executeRuntimeBridgeActionForBinding('operator.canSend',
        { chatId: body.chatId }, context.runtimeBindingId, { requireWhatsappReady: true }) as { supportsRequiredQuotes?: boolean } | undefined;
      supportsRequiredQuotes = admission?.supportsRequiredQuotes === true;
    }
    if ('attachmentId' in body.content) {
      const attachment = await this.db.operatorConsoleAttachment.findFirst({
        where: { id: body.content.attachmentId, runtimeBindingId: context.runtimeBindingId, sizeBytes: { gt: 0 }, expiresAt: { gt: new Date() } },
        select: { mimeType: true }
      });
      if (!attachment) throw httpError(404, 'Attachment expired or belongs to another account.');
      if (body.content.viewOnce && !(body.content.voice
        ? attachment.mimeType === 'audio/ogg'
        : /^(image|video)\//.test(attachment.mimeType))) {
        throw httpError(400, 'View once requires a photo, video or Ogg voice note.');
      }
    }
    if ('quotedMessageId' in body.content && body.content.quotedMessageId) {
      const { chatId } = body;
      const { runtimeBindingId } = context;
      const sourceChatId = body.content.quotedChatId ?? chatId;
      const identities = new IdentityAddressService(this.db);
      const sourceIsGroup = sourceChatId.endsWith('@g.us');
      const privateReply = sourceIsGroup && sourceChatId !== chatId && !chatId.endsWith('@g.us');
      const forbidden = () => httpError(403, 'Private replies must go to the original group message sender.');
      const aliases = sourceIsGroup || chatId.endsWith('@g.us') ? [] : await identities.savedPrivateAddresses(chatId) ?? [];
      const addresses = chatAddresses({ chatId, aliases });
      if (!privateReply && !addresses.includes(sourceChatId)) throw forbidden();
      const source = await this.findOperatorMessage(runtimeBindingId, sourceChatId, body.content.quotedMessageId, addresses);
      if (!source) throw httpError(404, 'The quoted message is unavailable.');
      if (privateReply) {
        if (source.fromMe || !source.authorWid) throw forbidden();
        if (source.authorWid !== chatId) {
          const resolved = await identities.resolvePersistedStableIdentities([source.authorWid, chatId]);
          if (resolved.length !== 2 || resolved[0]!.resolution.identityId !== resolved[1]!.resolution.identityId) throw forbidden();
        }
      }
      if (!supportsRequiredQuotes) throw httpError(409, 'This account runtime needs an update to send quoted replies.');
      if (await isArchivedMessageRevoked(this.db, {
        runtimeBindingId, addresses: sourceIsGroup ? [source.chatId] : addresses, waMsgId: source.waMsgId, fromMe: source.fromMe
      })) throw httpError(409, 'The quoted message was deleted.');
      body.content.quotedMessageId = source.waMsgId;
    }
    if(body.content.kind === 'sticker-pack') {
      const found=await this.db.operatorConsoleAttachment.count({where:{id:{in:body.content.attachmentIds},runtimeBindingId:context.runtimeBindingId,sizeBytes:{gt:0},mimeType:'image/webp',expiresAt:{gt:new Date()}}});
      if(found !== new Set(body.content.attachmentIds).size)throw httpError(404,'A sticker attachment expired or belongs to another account.');
    }
    let dedupeKey = 'console:' + context.runtimeBindingId + ':' + body.requestId;
    if (body.content.kind === 'native-web-message' && 'messageId' in body.content.operation) {
      const { chatId } = body;
      const { runtimeBindingId } = context;
      const aliases = chatId.endsWith('@g.us') ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(chatId) ?? [];
      const addresses = chatAddresses({ chatId, aliases });
      const source = await this.findOperatorMessage(runtimeBindingId, chatId, body.content.operation.messageId, addresses);
      if (!source || await isArchivedMessageRevoked(this.db, { runtimeBindingId, addresses, ...source })) {
        throw httpError(409, 'The event message is unavailable.');
      }
      body.content.operation.messageId = source.waMsgId;
    }
    if (body.content.kind === 'native-form-response') {
      requireNativeOperation('message', 'inline-form');
      const parent = await readFormParent(this.db,context.runtimeBindingId,body.chatId,body.content.parentMessageId);
      if (await isArchivedMessageRevoked(this.db, {
        runtimeBindingId: context.runtimeBindingId, addresses: [body.chatId], waMsgId: parent.parentId, fromMe: false
      })) throw httpError(409, 'The form was deleted.');
      body.content.answers = checkedFormAnswers(parent.form, body.content.answers);
      dedupeKey = formSubmissionKey(context.runtimeBindingId, body.chatId, parent.parentId);
      const received=await existingFormReply(this.db,context.runtimeBindingId,body.chatId,parent.parentId);
      if (received) {
        let same=false;
        try { same=isDeepStrictEqual(checkedFormAnswers(parent.form,received),body.content.answers); } catch { /* Older clients may use a different answer representation. */ }
        if(!same) throw httpError(409,'This form already has a different answer.');
        return {status:'submitted'};
      }
    }
    const payload = {kind:'operator-message' as const,content:body.content,operatorPrincipalId,requestId:body.requestId};
    const existing = await this.db.outboxMessage.findUnique({where:{dedupeKey}});
    if (existing && body.content.kind === 'native-form-response') {
      if (!isDeepStrictEqual((existing.payloadJson as {content?:unknown}).content,body.content))
        throw httpError(409,'This form already has a submission.');
      return {outboxId:existing.id,status:existing.status.toLowerCase()};
    }
    if(existing && (existing.chatId !== body.chatId || JSON.stringify(existing.payloadJson) !== JSON.stringify(payload))) {
      // JSON object ordering is irrelevant for an idempotency comparison.
      const prior = existing.payloadJson as {content?:unknown;operatorPrincipalId?:string};
      if(existing.chatId !== body.chatId || prior.operatorPrincipalId !== operatorPrincipalId || !isDeepStrictEqual(prior.content,payload.content)) throw httpError(409,'This send request ID was already used for different content.');
    }
    if (body.retryFailedVoice || body.retryFailedMedia) {
      const unavailable = body.retryFailedVoice ? 'This voice note is unavailable.' : 'This media message is unavailable.';
      if (!existing || existing.operatorPrincipalId !== operatorPrincipalId) throw httpError(404, unavailable);
      const result = await this.retryOutboxForRuntime(context, { id: existing.id, requireSafeOperatorRetry: true });
      if (result.kind === 'not-found') throw httpError(404, unavailable);
      if (result.kind === 'updated') await this.auditOperatorConsoleSystemAction('operator_console.message.queued', {
        runtimeBindingId: context.runtimeBindingId, chatId: body.chatId, outboxId: existing.id,
        operatorPrincipalId, kind: body.content.kind, retry: true,
      });
      return { outboxId: existing.id, status: 'queued' };
    }
    const queue = createOutboxDeliveryQueue(this.configForRuntime(context));
    try {
      const outboxId = await new OutboxService(this.db,new PrismaAuditLogger(this.db),context.runtimeBindingId,{wake:createOutboxWakeCallback(queue)}).enqueue({dedupeKey,chatId:body.chatId,payload,deliveryClass:'INTERACTIVE'});
      let draftCleanupFailed = false;
      if (body.draftUpdatedAt !== undefined) {
        await writeComposerDraft(this.db, { operatorId: operatorPrincipalId, whatsAppAccountId: context.whatsAppAccountId, chatId: body.chatId },
          { updatedAt: body.draftUpdatedAt, draft: null })
          .catch(() => {
            draftCleanupFailed = true;
            logger.warn({ outboxId }, 'Could not clear the composer draft after queueing an operator message');
          });
      }
      // enqueue records the operator atomically with the message.
      await this.auditOperatorConsoleSystemAction('operator_console.message.queued',{runtimeBindingId:context.runtimeBindingId,chatId:body.chatId,outboxId,operatorPrincipalId,kind:body.content.kind});
      return {outboxId,status:'queued',...(draftCleanupFailed ? { draftCleanupFailed: true } : {})};
    } finally { await queue.close(); }
  }

  async operatorChoices(operatorId:string, input?:unknown) {
    if(input!==undefined){
      const {key,value}=z.object({key:z.string().regex(/^(unit$|crew$|bot\/|inbox\/|sender\/)/).max(512),value:z.string().max(200)}).strict().parse(input);
      await this.db.operatorChoice.upsert({where:{operatorId_key:{operatorId,key}},create:{operatorId,key,value},update:{value}});
      return {saved:true};
    }
    return Object.fromEntries((await this.db.operatorChoice.findMany({where:{operatorId}})).map(r=>[r.key,r.value]));
  }

  async operatorComposerDraft(input: unknown, operatorId: string) {
    const body = composerDraftTargetSchema.parse(input);
    const { whatsAppAccountId } = await this.runtimeContextFromBody(body);
    return { stored: await readComposerDraft(this.db, { operatorId, whatsAppAccountId, chatId: body.chatId })
      .catch(() => { throw httpError(503, 'The draft could not be read.'); }) };
  }

  async saveOperatorComposerDraft(input: unknown, operatorId: string) {
    const body = composerDraftWriteSchema.parse(input);
    const { whatsAppAccountId } = await this.runtimeContextFromBody(body);
    const accepted = await writeComposerDraft(this.db, { operatorId, whatsAppAccountId, chatId: body.chatId }, body)
      .catch(() => { throw httpError(503, 'The draft could not be saved.'); });
    return { accepted };
  }

  async operatorDelivery(input: unknown, operatorPrincipalId?: string) {
    const body = operatorTargetSchema.extend({ outboxId: z.string().cuid().optional(), transcript: z.literal('true').optional() }).parse(input);
    const context = await this.runtimeContextFromBody(body);
    const aliases = body.transcript && !body.chatId.endsWith('@g.us')
      ? await new IdentityAddressService(this.db).savedPrivateAddresses(body.chatId) ?? [] : [];
    const addresses = chatAddresses({ chatId: body.chatId, aliases });
    const where = { runtimeBindingId: context.runtimeBindingId, chatId: body.transcript ? { in: addresses } : body.chatId,
      operatorPrincipalId: { not: null },
      ...(body.outboxId ? { id: body.outboxId } : {}) };
    const orderBy = [{ createdAt: 'desc' }, { id: 'desc' }] satisfies Prisma.OutboxMessageOrderByWithRelationInput[];
    if (!body.transcript) return this.db.outboxMessage.findMany({
      where, orderBy, take: 20,
      select: { id: true, status: true, createdAt: true, sentAt: true, lastError: true, providerMessageId: true, operatorRetrySafe: true }
    });
    const now = Date.now();
    const [active, failed, completed] = await Promise.all([
      this.db.outboxMessage.findMany({ where: { ...where, status: { in: ['PENDING', 'RETRYING'] } }, orderBy, take: 50 }),
      this.db.outboxMessage.findMany({ where: { ...where, status: 'FAILED', createdAt: { gte: new Date(now - pendingMessageRetentionMs) } }, orderBy, take: 20 }),
      this.db.outboxMessage.findMany({ where: { ...where, status: 'SENT', sentAt: { gte: new Date(now - 3 * 60_000) } }, orderBy, take: 20 })
    ]);
    const archive = this.chatArchiveForRuntime(context, 'account');
    return Promise.all([...active, ...failed, ...completed].flatMap(row => {
      const payload = row.payloadJson as OutboxPayload | null;
      if (payload?.kind !== 'operator-message') return [];
      return [(async (): Promise<OperatorPendingMessage> => {
        const { content } = payload;
        const quoted = 'quotedMessageId' in content && content.quotedMessageId;
        // A quote from another conversation can carry private context.
        const quote = quoted && (!content.quotedChatId || addresses.includes(content.quotedChatId)) && row.status !== 'SENT'
          ? await archive.getMessageDetail({ chatId: body.chatId, waMsgId: quoted }).catch(() => null) : null;
        return {
          ...previewOperatorMessage(content, quote ? { author: quote.authorIdentity?.displayName, text: quote.bodyText.slice(0, 280) } : undefined),
          requestId: payload.requestId, outboxId: row.id, createdAt: row.createdAt.getTime(),
          status: row.status === 'SENT' ? 'sent' : row.status === 'FAILED' ? 'failed' : 'pending',
          ...(row.providerMessageId ? { providerMessageId: row.providerMessageId } : {}),
          ...(row.status === 'FAILED' && row.lastError ? { reason: row.lastError } : {}),
          canRetry: row.status === 'FAILED' && row.operatorRetrySafe && row.operatorPrincipalId === operatorPrincipalId
        };
      })()];
    }));
  }

  async operatorRetryDelivery(input: unknown, operatorPrincipalId: string) {
    const body = operatorTargetSchema.extend({ outboxId: z.string().cuid() }).strict().parse(input);
    const context = await this.runtimeContextFromBody(body);
    const aliases = body.chatId.endsWith('@g.us') ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(body.chatId) ?? [];
    const addresses = chatAddresses({ chatId: body.chatId, aliases });
    const row = await this.db.outboxMessage.findFirst({ where: {
      id: body.outboxId, chatId: { in: addresses }, runtimeBindingId: context.runtimeBindingId,
      operatorPrincipalId, status: 'FAILED', operatorRetrySafe: true
    }, select: { id: true } });
    if (!row) throw httpError(409, 'This send cannot be safely retried.');
    const result = await this.retryOutboxForRuntime(context, { id: row.id, requireSafeOperatorRetry: true });
    if (result.kind === 'not-found') throw httpError(409, 'This send cannot be safely retried.');
    return { outboxId: row.id };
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
    const lifecycle = parsed.includeInactive && tree.ok && tree.groups.length ? await this.db.dismantledChat.findMany({
      where: { chatId: { in: tree.groups.map(group => group.chatId) } },
      select: { chatId: true, formerParentChatId: true, formerUnitId: true, formerRelationOwner: true, dismantledAt: true }
    }) : [];
    const historicalRelationships = tree.ok && lifecycle.length ? await pluginHistoricalRelationships(this.db, lifecycle, tree.groups,
      (pluginId, operation, payload) => this.invokePluginConsoleOperation(pluginId, operation, { ...payload, runtimeBindingId: selectedBinding.runtimeBindingId },
        { runtimeBindingId: selectedBinding.runtimeBindingId }, 'operator', 'read')) : [];
    return {
      ...tree, lifecycle, historicalRelationships,
      bindings,
      selectedBinding,
      database
    };
  }

  private templateMentionDirectory: TemplateMentionDirectory | undefined;

  async templateMentions(input: unknown) {
    const query = selectedRuntimeSchema.extend({
      unitId: z.string().trim().min(1), query: z.string().max(200).default(''),
      offset: z.coerce.number().int().min(0).max(100_000).default(0),
      people: z.enum(['true', 'false']).default('true').transform(value => value === 'true'),
      groups: z.enum(['true', 'false']).default('true').transform(value => value === 'true')
    }).parse(input);
    const context = await this.resolveRuntimeContext(query);
    this.templateMentionDirectory ??= new TemplateMentionDirectory(this.db,
      (runtimeBindingId, chatId) => this.executeRuntimeBridgeActionForBinding('group.liveDetail', { chatId }, runtimeBindingId));
    return this.templateMentionDirectory.search(context, query);
  }

  /** Read the enabled community contribution in the exact profile that serves the root. */
  private async communitySections(runtimeBindingId: string, root: string, ids: string[], unitId?: string) {
    if (!ids.length) return new Map<string, DirectorySection>();
    try {
      const runtime = await this.resolveRuntimeContext({ runtimeBindingId });
      const { plugins } = await discoverChatSurfaces(this.db, runtime, root);
      const providers = plugins.flatMap(({ manifest, contexts }) => {
        const slot = manifest.operatorConsole.communityDirectory;
        const context = contexts.find(ctx => ctx.target === 'community' && (!unitId || ctx.domainId === unitId));
        return slot && context ? [{ pluginId: manifest.pluginId, slot, context }] : [];
      });
      if (providers.length === 1) {
        const { pluginId, slot, context } = providers[0]!;
        return directoryAssignments((_, rootId, chatIds) => this.readChatContribution(
          pluginId, slot.stateOperation, runtime, context, { rootId, chatIds }, true), context.domainId, root, ids);
      }
    } catch { /* The ungrouped directory remains available if discovery fails. */ }
    return new Map<string, DirectorySection>();
  }

  async groupLiveDetail(input: unknown = {}) {
    const parsed = actionSchemas.groupChat.merge(groupRuntimeInputSchema).parse(input ?? {});
    try {
      const detail = await this.executeRuntimeBridgeActionForBinding('group.liveDetail', { chatId: parsed.chatId, includeDirectory: true }, parsed.runtimeBindingId);
      const links = z.object({ linkedGroups: z.array(z.object({ chatId: z.string() }).passthrough()) }).passthrough().safeParse(detail);
      if (!links.success || !links.data.linkedGroups.length) return detail;
      const groups = links.data.linkedGroups;
      const sections = await this.communitySections(parsed.runtimeBindingId, parsed.chatId, groups.map(group => group.chatId));
      if (!sections.size) return detail;
      return { ...links.data, linkedGroups: groups.map(group => ({ ...group, section: sections.get(group.chatId) })) };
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
    const result = await this.executeRuntimeBridgeActionForBinding('group.create', {
      title: parsed.title,
      participantWids: uniqueStrings(parsed.participantWids),
      ...(parsed.profileId ? { profileId: parsed.profileId } : {}),
      ...(parsed.autoSendInviteV4 !== undefined ? { autoSendInviteV4: parsed.autoSendInviteV4 } : {})
    }, parsed.runtimeBindingId);
    return this.markCreatedFixture(result, parsed.fixture);
  }

  async createWhatsappCommunity(input: unknown = {}) {
    const parsed = communityCreateInputSchema.parse(input ?? {});
    const result = await this.executeRuntimeBridgeActionForBinding('community.create', {
      title: parsed.title,
      ...(parsed.description ? { description: parsed.description } : {})
    }, parsed.runtimeBindingId);
    return this.markCreatedFixture(result, parsed.fixture);
  }

  /** 12-10: a group or community created as a test group gets the waap fixture flag (its community's groups follow it). */
  private async markCreatedFixture(result: unknown, fixture: boolean | undefined): Promise<unknown> {
    const chatId = fixture ? createdChatId(result) : undefined;
    if (!chatId) return result;
    await setChatFixture(this.db, { chatId, fixture: true, source: 'creation' });
    await new PrismaAuditLogger(this.db).record({ action: 'chat.fixture.set', targetJson: { chatId },
      metadataJson: { mark: 'fixture', actor: this.crewActor, source: 'creation' } }).catch(() => undefined);
    return result;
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
    return this.executeRuntimeBridgeActionForBinding('group.leaveLive', { chatId: parsed.chatId }, parsed.runtimeBindingId, { requireWhatsappReady: true });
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
      visibility: parsed.body.visibility,
      ...(parsed.body.profileId ? { profileId: parsed.body.profileId } : {})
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

  async nativeDismantleOperationForChat(input: unknown = {}) {
    const target = groupRuntimeInputSchema.extend({
      chatId: z.string().trim().endsWith('@g.us'),
      controlId: z.enum(['group.dismantle', 'community.dismantle'])
    }).strict().parse(input);
    return this.nativeControlOperations.status(nativeControlOperationId(target), target.runtimeBindingId);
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

  async attachGroupScope(input: unknown = {}) {
    const parsed = groupScopeMutationSchema.parse(input ?? {});
    if (await this.db.unitProfile.count({ where: { profileId: parsed.profileId } }) ||
        await this.db.unitAuthority.count({ where: { unit: { chats: { some: { chatId: parsed.chatId } } } } }))
      throw new Error('Configure profiles in the management unit.');
    const groups = await this.groupManagerForManagementTarget(parsed);
    await groups.attach(parsed.profileId, parsed.chatId, parsed.displayName);
    return groups.getGroupStatus(parsed.chatId);
  }

  async detachGroupScope(input: unknown = {}) {
    const parsed = groupScopeMutationSchema.parse(input ?? {});
    if (await this.db.unitProfile.count({ where: { profileId: parsed.profileId } }) ||
        await this.db.unitAuthority.count({ where: { unit: { chats: { some: { chatId: parsed.chatId } } } } }))
      throw new Error('Configure profiles in the management unit.');
    const groups = await this.groupManagerForManagementTarget(parsed);
    const count = await groups.detach(parsed.profileId, parsed.chatId);
    return {
      count,
      group: await groups.getGroupStatus(parsed.chatId)
    };
  }

  async transferableUnits(input: unknown) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    return this.crews.ownedUnits(context.runtimeBindingId);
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
    const parsed = selectedRuntimeSchema.merge(optionalProfileIdSchema).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    await this.migrateOfficialPluginIdsForRuntime(context);
    return this.scopeManagerForRuntime(context).dumpScopes(parsed.profileId) ?? [];
  }

  async scopeConsoleDetail(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      profileId: z.string().trim().min(1)
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return null;
    }
    await this.migrateOfficialPluginIdsForRuntime(context);
    const scope = await this.scopeManagerForRuntime(context).getConsoleScope(parsed.profileId);
    if (!scope) return null;
    const [enabled, unit] = await Promise.all([
      enabledByProfile(this.db, context, [parsed.profileId]),
      settingsUnit(this.db, context.runtimeBindingId, parsed.profileId)
    ]);
    return { ...scope, servesSettingsUnit: Boolean(unit), enabledToolPlugins: [...(enabled.get(parsed.profileId) ?? [])] };
  }

  async scopeTree(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.extend({
      rootProfileId: z.string().trim().min(1).optional()
    }).parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      return { roots: [], database };
    }
    return this.scopeManagerForRuntime(context).buildTree(parsed.rootProfileId);
  }

  async installedPluginsOverview(input: unknown = {}) {
    const parsed = selectedRuntimeSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    return this.pluginStore.getInstalledStore(context);
  }

  /** Only public role declarations. Assignments and overrides stay with the owning plugin. */
  async machineReadRoles(runtimeBindingId: string) {
    await this.resolveRuntimeContext({ runtimeBindingId });
    const plugins = await this.db.pluginInstallation.findMany({
      where: { status: 'INSTALLED' }, orderBy: { pluginId: 'asc' },
      select: { pluginId: true, packageManifestJson: true, manifestJson: true }
    });
    const roles = plugins.flatMap(plugin => {
      const pkg = pluginPackageManifestSchema.safeParse(plugin.packageManifestJson);
      if (!pkg.success || pkg.data.pluginId !== plugin.pluginId) return [];
      const runtime = plugin.manifestJson;
      const messages = runtime && typeof runtime === 'object' && !Array.isArray(runtime) ? runtime.defaultMessages : null;
      return pkg.data.roles.map(role => {
        const label = messages && typeof messages === 'object' && !Array.isArray(messages) ? messages[role.labelKey] : null;
        return { name: plugin.pluginId + ':' + role.key, label: typeof label === 'string' ? label : role.key };
      });
    });
    return { machineRead: true, roles };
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
    const query = z.object({ runtimeBindingId: optionalRuntimeBindingIdSchema, profileId: z.string().min(1).optional() }).parse(input);
    if (query.runtimeBindingId) await this.resolveRuntimeContext(query);
    const installations = await this.db.pluginInstallation.findMany({ where: { status: 'INSTALLED' }, orderBy: { installedAt: 'desc' } });
    const instances = query.profileId ? await this.db.pluginInstance.findMany({ where: { botProfileId: query.profileId, enabled: true } }) : undefined;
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
    const detail = await this.pluginStore.getPlugin(pluginId, context);
    const ids = detail.enabledScopes.filter((id): id is string => typeof id === 'string');
    const profiles = ids.length ? await this.db.botProfile.findMany({
      where: { id: { in: ids } }, orderBy: [{ name: 'asc' }, { id: 'asc' }],
      select: { id: true, name: true, kind: true, account: { select: {
        runtimeBinding: { select: { id: true, displayName: true } }
      } } }
    }) : [];
    return { ...detail, enabledProfiles: profiles.map(({ account, ...profile }) => ({
      ...profile, runtimeBindingId: account?.runtimeBinding?.id, botName: account?.runtimeBinding?.displayName
    })) };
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

  pluginUpdatePolicy() {
    return this.pluginStore.updates.policy();
  }

  async configurePluginUpdates(input: { enabled: boolean } | { pluginId: string; exempt: boolean }) {
    const policy = 'pluginId' in input
      ? await this.pluginStore.updates.configure(input.exempt, input.pluginId)
      : await this.pluginStore.updates.configure(input.enabled);
    await this.auditOperatorConsoleSystemAction('plugin.update-policy.changed', input);
    return policy;
  }

  previewPluginUpdates() {
    return this.pluginStore.previewUpdates();
  }

  async updateAllPlugins(body: unknown) {
    const expected = requireReviewedUpdates(body);
    const actor = await this.ensureOperatorConsoleActorIdentityId();
    // Let the batch finish independently of the browser or its HTTP timeout.
    return new Promise<{ started: true }>((resolve, reject) => {
      void this.pluginStore.updateAll('manual', actor, () => resolve({ started: true }), expected).catch(error => {
        logger.warn({ error }, 'Manual plugin update batch failed');
        reject(error);
      });
    });
  }

  async machineUpdatePlugin(input: Extract<MachineCommand, { kind: 'plugin-update' }>) {
    const actorIdentityId = await this.ensureOperatorConsoleMachineActorIdentityId();
    await this.auditOperatorConsoleMachineRequest(actorIdentityId, input.kind, {
      pluginId: input.pluginId, version: input.version
    });
    return this.pluginStore.update(input.pluginId, actorIdentityId, input.version, 'operator-console-machine');
  }

  async machineConfigureAssistantAcknowledgement(input: Extract<MachineCommand, { kind: 'assistant-acknowledgement' }>) {
    const context = await this.resolveRuntimeContext(input);
    const instance = await this.db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId: 'official.nl-assistant', botProfileId: input.profileId } },
      select: { configJson: true, botProfile: { select: { whatsAppAccountId: true } } }
    });
    if (!instance || instance.botProfile.whatsAppAccountId !== context.whatsAppAccountId) {
      throw httpError(404, 'AI Assistant is not configured in this Bot Profile.');
    }
    const updated = withAssistantAcknowledgement(instance.configJson, input.text, input.delaySeconds);
    const actorIdentityId = await this.ensureOperatorConsoleMachineActorIdentityId();
    await this.auditOperatorConsoleMachineRequest(actorIdentityId, input.kind, {
      pluginId: 'official.nl-assistant', profileId: input.profileId,
      runtimeBindingId: input.runtimeBindingId, delaySeconds: input.delaySeconds
    });
    const result = await this.pluginStore.configure('official.nl-assistant', input.profileId, updated, context,
      actorIdentityId, 'operator-console-machine');
    const configurationEffect = await this.runPluginConfigurationAction(context.runtimeBindingId, 'official.nl-assistant');
    return configurationEffect === undefined ? result : { ...result, configurationEffect };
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

  async enablePluginScope(input: { pluginId: string; profileId: string; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    const result = await this.pluginStore.enable(input.pluginId, input.profileId, context);
    const configurationEffect = await this.runPluginConfigurationAction(context.runtimeBindingId, input.pluginId);
    const loaded = await this.pluginStore.consolePlugin(input.pluginId, context);
    const operationId = loaded?.source.plugin.manifest.configuration?.profileEnabledOperationId;
    const unitEnabledResult = loaded && operationId ? await this.invokeLoadedPluginConsoleOperation(loaded, context,
      operationId, { profileId: input.profileId, runtimeBindingId: context.runtimeBindingId }, 'operator') : undefined;
    return { ...result, ...(configurationEffect !== undefined ? { configurationEffect } : {}),
      ...(unitEnabledResult !== undefined ? { unitEnabledResult } : {}) };
  }

  async disablePluginScope(input: { pluginId: string; profileId: string; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    return this.pluginStore.disable(input.pluginId, input.profileId, context);
  }

  async configurePluginScope(input: { pluginId: string; profileId: string; config?: unknown; runtimeBindingId?: string | undefined }) {
    const context = await this.resolveRuntimeContext(input);
    const result = await this.pluginStore.configure(input.pluginId, input.profileId, input.config ?? {}, context);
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

  async executeOperatorConsoleAction(actionId: string, body: unknown, operatorId?: string) {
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

    const runtimeBody = actionId === 'whatsapp.transport.pairing.request' ||
      actionId === 'whatsapp.transport.qr.start' ||
      actionId === 'whatsapp.transport.unpair' ||
      actionId === 'whatsapp.account.displayName.set' ||
      actionId === 'official.address-book-sync.backfill' ||
      actionId === 'official.sticker-thief.reimportArchive' ||
      // The runtime's participant schemas are strict: send only the group and participant fields.
      actionId === 'group.participants.add' ||
      actionId === 'group.participants.promote'
      ? runtimeBridgeActionBody(actionBody)
      : actionBody;
    const result = action.runtime === 'bot'
      ? await this.executeRuntimeBridgeActionForBinding(actionId, runtimeBody, (await this.resolveRuntimeContext(envelope)).runtimeBindingId)
      : await this.executeImplementedOperatorConsoleAction(actionId, actionBody, operatorId);
    if (action.mutation !== 'none') {
      await this.auditOperatorConsoleAction(actionId, actionBody);
    }
    return {
      ok: true,
      actionId,
      result
    };
  }

  private scopeTransferConsoleInstance: ScopeTransferConsole | undefined;
  private crewRegistryInstance: CrewRegistry | undefined;

  /** Worker crews (employer bot + workers); phase 1 is the record and the standby duty. */
  private get crews(): CrewRegistry {
    this.crewRegistryInstance ??= new CrewRegistry(this.db, new PrismaAuditLogger(this.db));
    return this.crewRegistryInstance;
  }

  private get crewActor(): string {
    return `operator-console:${this.operatorConsoleActorWid}`;
  }

  /** The "Move community to another bot" steps (#186); the console has the database, Redis and plugin-data volume. */
  private get scopeTransfer(): ScopeTransferConsole {
    this.scopeTransferConsoleInstance ??= new ScopeTransferConsole(this.db, {
      redisUrl: this.config.REDIS_URL,
      actor: () => `operator-console:${this.operatorConsoleActorWid}`,
      hostRoles: (bindingId) => this.bindingHostRoles(bindingId)
    });
    return this.scopeTransferConsoleInstance;
  }

  /** A binding's host roles from its env file with its RuntimeBindingConfig row on top (the row wins at startup). */
  private async bindingHostRoles(bindingId: string): Promise<{ chatArchiveUnitIds: string[]; registrationSender: boolean } | undefined> {
    const binding = await this.db.runtimeBinding.findUnique({ where: { id: bindingId }, select: { envFile: true } });
    if (!binding?.envFile) return undefined;
    const root = path.resolve(process.env.WABP_RUNTIME_CONFIG_ROOT || this.repoRoot);
    const envPath = path.resolve(root, binding.envFile);
    // A missing file must read as unknown (a note), never as "no roles" through the example env fallback.
    if (!existsSync(envPath)) return undefined;
    const env = readEnvMap(envPath, path.join(this.repoRoot, '.env.docker.example'));
    const row = await this.db.runtimeBindingConfig.findUnique({ where: { runtimeBindingId: bindingId }, select: { configJson: true } });
    const merged: Record<string, string> = { ...env };
    for (const [key, value] of Object.entries((row?.configJson ?? {}) as Record<string, unknown>)) {
      if (typeof value === 'string' || typeof value === 'number' || typeof value === 'boolean') merged[key] = String(value);
    }
    const { chatArchiveUnitIds, registrationSender } = deploymentBindingRoles(merged);
    return { chatArchiveUnitIds, registrationSender };
  }

  private async executeImplementedOperatorConsoleAction(actionId: string, body: unknown, operatorId?: string): Promise<unknown> {
    switch (actionId) {
      case 'crew.overview':
        return this.crews.overview();
      case 'crew.create':
        return this.crews.create({ ...actionSchemas.crewCreate.parse(body), actor: this.crewActor });
      case 'crew.rename':
        return this.crews.rename({ ...actionSchemas.crewRename.parse(body), actor: this.crewActor });
      case 'crew.worker.add': {
        const input = actionSchemas.crewWorker.parse(body);
        return this.crews.addWorker({ specialties: input.specialties, expected: input.expected, crewId: input.crewId, workerBindingId: input.workerBindingId, ...(input.duties ? { duties: input.duties } : {}), actor: this.crewActor });
      }
      case 'crew.worker.duties':
        return this.crews.setDuties({ ...actionSchemas.crewWorkerDuties.parse(body), actor: this.crewActor });
      case 'crew.worker.remove': {
        const reviewed = z.object({ expectedRoster: z.array(z.string().trim().min(1)).min(1) }).safeParse(body);
        if (!reviewed.success) throw httpError(428, 'Refresh the console and review this crew before removing a member.');
        return this.crews.removeWorker({ ...actionSchemas.crewWorkerReason.parse(body), ...reviewed.data, actor: this.crewActor });
      }
      case 'crew.employer.swap':
        return this.crews.swapEmployer({ ...actionSchemas.crewWorkerReason.parse(body), actor: this.crewActor });
      case 'crew.remove':
        return this.crews.remove({ ...actionSchemas.crewRemove.parse(body), actor: this.crewActor });
      case 'crew.role.drain':
        return this.crews.setRoleDrain({ ...actionSchemas.crewRoleDrain.parse(body), actor: this.crewActor });
      case 'chat.crew.overview':
        return crewChatOverview(this.db, actionSchemas.crewChat.parse(body));
      case 'operational.route.move':
        return moveOperationalRoute(this.db, actionSchemas.operationalRoute.parse(body), this.crewActor);
      case 'chat.profile.select': {
        const { profileId, copyName, ...target } = actionSchemas.chatProfile.parse(body);
        if (!copyName) return this.db.$transaction(tx => assignChatProfile(tx, target, profileId, this.crewActor));
        if (!profileId) throw httpError(400, 'Choose a source profile.');
        const context = await this.runtimeContextFromBody({ runtimeBindingId: target.bindingId });
        return new ScopeDuplicationService(this.db, context.whatsAppAccountId, target.bindingId).duplicate({
          sourceProfileId: profileId, name: copyName, assignTo: target, copyPlugins: true, copyLanguage: true,
          copyGroups: false, copyAccess: false, copyIdentityPluginConfig: false
        }, { actorIdentityId: await this.ensureOperatorConsoleActorIdentityId(), actorWid: this.operatorConsoleActorWid });
      }
      case 'chat.crew.stand-aside':
        return this.db.$transaction(async tx => {
          const input = actionSchemas.crewChatStandAside.parse(body);
          await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtext('runtime.crews.v1'))`;
          await tx.bot.updateMany({ where: { account: { runtimeBinding: { id: input.bindingId } } }, data: { revision: { increment: 1 } } });
          return setChatStandsAside(tx, { ...input, actor: this.crewActor });
        });
      case 'crew.units':
        return crewUnits(this.db, actionSchemas.crewUnits.parse(body));
      case 'crew.chats':
        return crewChats(this.db, actionSchemas.crewChats.parse(body));
      case 'crew.inbox':
        return this.crewInbox(actionSchemas.crewInbox.parse(body), operatorId);
      case 'crew.inbox.avatars':
        return this.crewInboxAvatars(actionSchemas.crewInboxAvatars.parse(body));
      case 'chat.serving':
        return chatServing(this.db, actionSchemas.chatServing.parse(body));
      case 'unit.detail':
        return unitDetail(this.db, actionSchemas.unitDetail.parse(body));
      case 'chat.fixture.set': {
        const input = actionSchemas.chatFixture.parse(body);
        const fixture = input.mark === 'inherit' ? null : input.mark === 'fixture';
        await setChatFixture(this.db, { chatId: input.chatId, fixture, source: 'operator' });
        await new PrismaAuditLogger(this.db).record({ action: 'chat.fixture.set', targetJson: { chatId: input.chatId },
          metadataJson: { mark: input.mark, actor: this.crewActor } }).catch(() => undefined);
        return { chatId: input.chatId, mark: input.mark };
      }
      case 'profile.usage':
        return profileUsage(this.db, actionSchemas.profileUsage.parse(body).botProfileId);
      case 'person.crew.overview':
        return crewPersonOverview(this.db, actionSchemas.crewPerson.parse(body));
      case 'person.crew.profiles':
        return changePersonProfiles(this.db, { ...actionSchemas.crewPersonChange.parse(body), actor: this.crewActor });
      case 'scope.transfer.overview':
        return this.scopeTransfer.overview(actionSchemas.scopeTransferOverview.parse(body));
      case 'scope.transfer.apply':
        return this.scopeTransfer.apply(actionSchemas.scopeTransferApply.parse(body));
      case 'scope.transfer.jobs.move':
        return this.scopeTransfer.moveJobs(actionSchemas.scopeTransferJobs.parse(body));
      case 'scope.transfer.rollback':
        return this.scopeTransfer.rollback(actionSchemas.scopeTransferRollback.parse(body));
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
        const profileId = await this.groupManagerForRuntime(context).newScope(this.operatorConsoleActorWid, input.kind, input.name,
          { memberCollection: input.memberCollection });
        return { profileId };
      }
      case 'group.attach': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupScopeLink.parse(body);
        await this.groupManagerForRuntime(context).attach(input.profileId, input.chatId);
        return { profileId: input.profileId, chatId: input.chatId, attached: true };
      }
      case 'group.detach': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.groupScopeLink.parse(body);
        const count = await this.groupManagerForRuntime(context).detach(input.profileId, input.chatId);
        return { profileId: input.profileId, chatId: input.chatId, count };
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
      case 'group.coveragePolicy': {
        const context = await this.runtimeContextFromBody(body);
        return this.groupManagerForRuntime(context).getCommunityInheritancePolicy(actionSchemas.groupChat.parse(body).chatId);
      }
      case 'account.inspect': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.accountTarget.parse(body);
        return this.accountManagerForRuntime(context).profile({
          wid: input.wid,
          transport: this.cachedContactTransport(context.whatsAppAccountId),
          ...(input.unitId ? { unitId: input.unitId } : {}),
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
            transport: this.cachedContactTransport(context.whatsAppAccountId),
            ...(input.unitId ? { unitId: input.unitId } : {}),
            ...(input.groupId ? { groupId: input.groupId } : {})
          })
        };
      }
      case 'account.list': {
        const context = await this.runtimeContextFromBody(body);
        const accountManager = this.accountManagerForRuntime(context);
        const input = actionSchemas.accountList.parse(body);
        if (!input.mode) {
          // The cached transport reads the contact table itself; there is nothing to refresh.
          return accountManager.listKnownAccountInventory(this.cachedContactTransport(context.whatsAppAccountId), { refreshContacts: false });
        }
        if (input.mode === 'known-type') {
          const value = parseKnownType(input.value);
          if (!value) {
            throw httpError(400, 'Expected value to be bot_group or bot_contact.');
          }
          return accountManager.listKnownType(value, this.cachedContactTransport(context.whatsAppAccountId));
        }
        const accessPlane = parseAccessPlane(input.value);
        if (!accessPlane) {
          throw httpError(400, 'Expected value to be group_admin or group_member.');
        }
        return accountManager.listAccessPlane(accessPlane, input.unitId);
      }
      case 'scope.list':
        return this.scopesList(body);
      case 'scope.dump':
        return this.scopesDump(body);
      case 'scope.tree': {
        const input = optionalProfileIdSchema.parse(body);
        return this.scopeTree({ ...selectedRuntimeSchema.parse(body), ...(input.profileId ? { rootProfileId: input.profileId } : {}) });
      }
      case 'scope.duplicate': {
        const input = actionSchemas.scopeDuplicate.parse(body);
        const context = await this.runtimeContextFromBody(input);
        const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
        try {
          return await new ScopeDuplicationService(
            this.db,
            context.whatsAppAccountId,
            context.runtimeBindingId
          ).duplicate({
            sourceProfileId: input.sourceProfileId,
            name: input.name,
            copyPlugins: input.copyPlugins,
            copyLanguage: input.copyLanguage,
            copyGroups: input.copyGroups,
            copyAccess: input.copyAccess,
            copyIdentityPluginConfig: input.copyIdentityPluginConfig
          }, {
            actorIdentityId,
            actorWid: this.operatorConsoleActorWid,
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
        const input = actionSchemas.unitTimezone.parse(body);
        const context = await this.runtimeContextFromBody(input);
        const result = await this.scopeManagerForRuntime(context).setTimezone(input.profileId, input.timezone);
        if (!result) throw httpError(404, `Bot Profile not found: ${input.profileId}`);
        return result;
      }
      case 'scope.reviewSettings': {
        const input = z.object({ runtimeBindingId: requiredRuntimeBindingIdSchema, profileId: z.string().min(1) }).strict().parse(body);
        const context = await this.runtimeContextFromBody(input);
        const result = await this.scopeManagerForRuntime(context).markSettingsReviewed(input.profileId);
        if (!result.count) throw httpError(404, 'Bot Profile unavailable.');
        return { changed: true };
      }
      case 'scope.rename': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.scopeRename.parse(body);
        try {
          const result = await this.scopeManagerForRuntime(context).renameScope(input.profileId, input.name);
          if (!result) {
            throw httpError(404, `Bot Profile not found: ${input.profileId}`);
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
        return this.scopeManagerForRuntime(context).deleteScope(input.profileId, input);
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
        return this.languageServiceForChange(this.configForRuntime(context)).installFromDirectory(input.sourcePath, languageScope(input.scope));
      }
      case 'language.enable': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.languageLocaleScope.parse(body);
        const count = await this.languageServiceForChange(this.configForRuntime(context)).setPackLocaleEnabled(input.locale, true, languageScope(input.scope));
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
        const locale = normalizeLocale(input.locale);
        const profile = input.subjectKind === 'PROFILE' ? await this.db.botProfile.findUniqueOrThrow({
          where: { id: input.subjectId }, select: { whatsAppAccountId: true }
        }) : undefined;
        const account = profile ? await profileLanguageAccount(this.db, input.subjectId, context.whatsAppAccountId) : context.whatsAppAccountId;
        const i18n = new I18nService({ db: this.db, whatsAppAccountId: account });
        await i18n.loadInstalledLanguagePacks();
        if (profile && locale !== i18n.getDefaultLocale() && !input.confirm)
          throw httpError(400, 'Confirm potential translation costs before changing the reply language.');
        if (profile && locale !== i18n.getDefaultLocale() && !await this.db.languagePackInstallation.findFirst({
          where: { scopeKind: 'PROFILE', subjectId: input.subjectId, locale, enabled: true }, select: { id: true }
        })) {
          const scope = { kind: 'PROFILE' as const, subjectId: input.subjectId };
          const source = (await this.languagePackSources(context)).find(s => s.valid && 'locale' in s && s.locale === locale);
          if (source) {
            await i18n.installFromDirectory(source.sourcePath, scope);
          } else if (input.generate && input.confirm && !i18n.hasLocaleForSubject('PROFILE', input.subjectId, locale)) {
            // Generated translations belong to this profile. Production application files are immutable.
            const generated = await generateLanguagePack({
              locale, outDir: this.resolveLanguagePackOutputPath(locale, undefined), write: false,
              sourceCatalogs: await collectInstalledLanguageCatalogs(this.db),
              translation: this.languagePackTranslationOptions({ locale, runtimeBindingId: context.runtimeBindingId,
                scope, translate: true, translateStale: true }, context)
            });
            if (countLanguageKeys(generated.summary.translationFailedKeys) || countLanguageKeys(generated.summary.missingTranslationKeys))
              throw httpError(409, 'Translation was incomplete. Check AI routing and usage. The reply language has not changed.');
            await i18n.installDefinition(generated, scope);
          }
        }
        await i18n.setLocalePreference(input.subjectKind, input.subjectId, locale);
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
      case 'language.revision.retry':
      case 'language.revision.rollback': {
        const context = await this.runtimeContextFromBody(body);
        const { revisionId } = z.object({ revisionId: z.string().min(1) }).parse(body);
        if (actionId === 'language.revision.rollback') {
          await rollbackLanguageRevision(this.db, context.whatsAppAccountId, revisionId);
        } else {
          const queue = createLanguageJobQueue(this.configForRuntime(context));
          try { await retryLanguageRevision(this.db, context.whatsAppAccountId, revisionId, queue); } finally { await queue.close(); }
        }
        return { revisionId };
      }
      case 'language.generate':
        return this.generateLanguagePackForOperator({ ...actionSchemas.languageGenerate.parse(body), ...selectedRuntimeSchema.parse(body) });

      case 'plugin.list':
      case 'plugin.wabs':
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
          input.profileId,
          input.key,
          this.operatorConsoleActorWid
        );
      }
      case 'plugin.configReset': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginScope.parse(body);
        return (await this.pluginStore.createPluginManager(context)).resetConfig(
          input.pluginId,
          input.profileId,
          this.operatorConsoleActorWid
        );
      }
      case 'plugin.status': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginScope.parse(body);
        return { text: await (await this.pluginStore.createPluginManager(context)).status(input.pluginId, input.profileId) };
      }
      case 'plugin.verify':
        return this.verifyPlugin(actionSchemas.pluginId.parse(body));
      case 'plugin.trust':
        return this.trustPlugin(actionSchemas.pluginTrust.parse(body));
      case 'plugin.reload': {
        const context = await this.runtimeContextFromBody(body);
        const input = actionSchemas.pluginReload.parse(body);
        return (await this.pluginStore.createPluginManager(context)).reload(input.pluginId);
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

  private languagePackTranslationOptions(input: LanguageGenerateInput, context: SelectedRuntimeContext): GenerateLanguagePackTranslationOptions | undefined {
    if (!input.translate || input.check) return undefined;
    if (input.apiKeySetting) throw httpError(400, 'Add the credential in AI Accounts and qualify its model for translation.');
    const scope = languageScope(input.scope);
    return {
      provider: new RoutedTranslationProvider(this.db, this.configForRuntime(context), { feature: PACK_TRANSLATION_TASK,
        accountId: context.whatsAppAccountId, profileId: scope.kind === 'PROFILE' ? scope.subjectId : undefined,
        localOnly: scope.kind === 'GROUP' || scope.kind === 'IDENTITY', provider: input.provider, model: input.translationModel }),
      sourceLocale: input.sourceLocale, translateExisting: input.translateExisting,
      translateStale: input.translateStale, batchSize: input.translationBatchSize
    };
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

  private accountManagerForRuntime(context: SelectedRuntimeContext): AccountManager {
    return new AccountManager(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private opsForRuntime(context: SelectedRuntimeContext): OpsService {
    return new OpsService(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private async retryOutboxForRuntime(
    context: SelectedRuntimeContext,
    input: { id: string; actorIdentityId?: string; requireSafeOperatorRetry?: boolean }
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

  private chatArchiveForRuntime(context: SelectedRuntimeContext, perspective?: 'account', pool?: string[]): ChatArchiveService {
    return new ChatArchiveService(this.db, context.whatsAppAccountId, {
      mediaStore: new LocalChatArchiveMediaStore(this.config.MEDIA_STORAGE_DIR),
      runtimeBindingId: context.runtimeBindingId,
      lineage: async () => {
        const view = await archiveView(this.db, context.runtimeBindingId, perspective);
        if (!pool) return view;
        const primary = new Set(view.segments.map(s => s.runtimeBindingId));
        const extraBindings = pool.filter(b => !primary.has(b));
        return { ...view, extraBindings };
      }
    });
  }

  private chatArchiveAccessForRuntime(context: SelectedRuntimeContext): ChatArchiveAccessService {
    return new ChatArchiveAccessService(this.db, context.whatsAppAccountId, context.runtimeBindingId);
  }

  private async assertScopeForRuntime(context: SelectedRuntimeContext, unitId: string): Promise<void> {
    const scope = await this.db.botProfile.findFirst({
      where: { id: unitId, whatsAppAccountId: context.whatsAppAccountId },
      select: { id: true }
    });
    if (!scope) {
      throw httpError(404, `Bot Profile not found: ${unitId}`);
    }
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
    options: RuntimeBridgeActionOptions = {}
  ): Promise<unknown> {
    const binding = await this.resolveRuntimeContext({ runtimeBindingId });
    options.signal?.throwIfAborted();
    if (!binding.envFile) {
      throw httpError(409, `Bot ${runtimeBindingId} does not have a runtime env file.`);
    }
    return this.executeRuntimeBridgeAction(actionId, body, binding.envFile, options);
  }

  private async executeRuntimeBridgeAction(
    actionId: string,
    body: unknown,
    envFile?: string | undefined,
    options: RuntimeBridgeActionOptions = {}
  ): Promise<unknown> {
    const target = this.runtimeBridgeActionTarget(envFile);
    const status = await this.assertRuntimeBridgeTarget(target, options.signal);
    options.signal?.throwIfAborted();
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

    const timeoutMs = options.timeoutMs ?? (actionId === 'transport.privateProbes.status' ? 150_000 : actionId === 'group.liveDetail'
      ? RUNTIME_BRIDGE_LIVE_DETAIL_ACTION_TIMEOUT_MS
      : undefined);
    // The account keeps working when the console stops waiting, so say that instead of "unreachable".
    const timedOutError = () => options.stillRunningOnTimeout
      ? httpError(504, PLUGIN_CONSOLE_ACTION_STILL_RUNNING)
      : new RuntimeBridgeTimeoutError(target.appBaseUrl, timeoutMs!, `action ${actionId}`);
    const controller = timeoutMs === undefined ? undefined : new AbortController();
    const signal = options.signal && controller
      ? AbortSignal.any([controller.signal, options.signal]) : options.signal ?? controller?.signal;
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
          ...(signal ? { signal } : {})
        });
      } catch (error) {
        if (timedOut && timeoutMs !== undefined) {
          throw timedOutError();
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
          throw timedOutError();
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

  private async assertRuntimeBridgeTarget(target: RuntimeBridgeActionTarget, signal?: AbortSignal): Promise<BotRuntimeConnectionStatus> {
    try {
      return await fetchRuntimeBridgeStatus(target, signal);
    } catch (error) {
      if (error instanceof RuntimeBridgeClientError) {
        throw httpError(error.statusCode, error.message);
      }
      throw httpError(502, error instanceof Error ? error.message : String(error));
    }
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

  private languageServiceForChange(config: AppConfig) {
    return new I18nService({ db: this.db, whatsAppAccountId: config.WHATSAPP_ACCOUNT_ID, onPackEnabled: async () => {
      const queue = createLanguageJobQueue(config);
      try { await scheduleLanguageRevisions(this.db, config.WHATSAPP_ACCOUNT_ID, queue); }
      finally { await queue.close(); }
    } });
  }

  async languagePacks(input: unknown = {}) {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const database = await this.databaseStatus();
    if (!database.ok) {
      return [];
    }
    const packs = await this.db.languagePackInstallation.findMany({
      where: { OR: [{ whatsAppAccountId: context.whatsAppAccountId }, { scopeKind: 'PROFILE' }] },
      orderBy: [{ scopeKind: 'asc' }, { subjectId: 'asc' }, { locale: 'asc' }, { packId: 'asc' }],
      include: { revisions: { orderBy: { createdAt: 'desc' }, take: 8,
        select: { id: true, previousId: true, state: true, changedKeysJson: true, errorCode: true, createdAt: true } } }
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
          where: { OR: [{ whatsAppAccountId: context.whatsAppAccountId }, { subjectKind: 'PROFILE' }] },
          orderBy: [{ subjectKind: 'asc' }, { subjectId: 'asc' }, { updatedAt: 'desc' }, { id: 'asc' }]
        })
      : [];
    const i18n = new I18nService();
    const installedLocales = uniqueStrings([
      i18n.getDefaultLocale(),
      ...installedPacks.filter((pack) => pack.enabled && pack.scopeKind === 'GLOBAL').map((pack) => pack.locale)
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
            subjectId: pack.subjectId,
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
      sourceCatalogs: await collectInstalledLanguageCatalogs(this.db),
      locale,
      packId: input.packId,
      version: input.version,
      displayName: input.displayName,
      fallbackLocale: input.fallbackLocale,
      placeholderMode: input.placeholderMode as LanguagePackPlaceholderMode | undefined,
      obsoleteKeyStrategy: input.obsoleteKeyStrategy as ObsoleteKeyStrategy | undefined,
      translation: this.languagePackTranslationOptions(input, context),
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
      return { chats: [], historyCandidates: [], results: [], database };
    }
    const selectedConfig = this.configForRuntime(context);
    const archive = this.chatArchiveForRuntime(context);
    const [chats, historyCandidates, results] = await Promise.all([
      archive.listChats(),
      this.archiveHistoryCandidatesForRuntime(context),
      parsed.query?.trim() ? this.chatSearch(parsed) : Promise.resolve([])
    ]);
    return { chats, historyCandidates, results, database };
  }

  async chatArchiveChats(input: unknown = {}) {
    const parsed = chatArchiveChatsInputSchema.parse(input);
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) throw httpError(503, 'Chat archive storage is unavailable.');
    const archive = this.chatArchiveForRuntime(context, parsed.perspective);
    const dates = {
      ...(parsed.since ? { since: parseIsoDate(parsed.since, 'since') } : {}),
      ...(parsed.until ? { until: parseIsoDate(parsed.until, 'until') } : {})
    };
    if (dates.since && dates.until && dates.since >= dates.until) throw httpError(400, 'The start date must precede the end date.');
    const [chats, counts, matches] = await Promise.all([
      archive.listChats({ includeExpired: false }),
      archive.messageCountsByChat(dates),
      parsed.query ? archive.messageCountsByChat({ ...dates, query: parsed.query }) : Promise.resolve([])
    ]);
    const countsByChat = new Map(counts.map(row => [row.chatId, row.count]));
    const matchesByChat = new Map(matches.map(row => [row.chatId, row.count]));
    const groups = [];
    const items = [];
    for (const chat of chats) {
      if ((parsed.chatId && parsed.chatId !== chat.chatId) ||
          (parsed.status === 'active' && chat.retired) || (parsed.status === 'retired' && !chat.retired)) continue;
      const total = countsByChat.get(chat.chatId) ?? 0;
      if (!total) continue;
      const title = chat.chatDisplayName || chat.groupDisplayName || chat.chatId;
      const summary = { id: chat.chatId, title, kind: chat.context === 'private' ? 'personal' as const : 'group' as const,
        retired: chat.retired, messageCount: total, firstMessageAt: chat.firstMessageAt?.toISOString() ?? null,
        lastMessageAt: chat.lastMessageAt?.toISOString() ?? null };
      if (parsed.includeGroupSummaries && summary.kind === 'group') {
        groups.push({ ...summary, ...(chat.communityChatId ? { community: { id: chat.communityChatId } } : {}) });
      }
      const titleMatch = !parsed.query || `${title} ${chat.chatId}`.toLocaleLowerCase().includes(parsed.query.toLocaleLowerCase());
      const count = titleMatch ? total : matchesByChat.get(chat.chatId) ?? 0;
      if (count) items.push({ ...summary, messageCount: count });
    }
    items.sort((a, b) => (b.lastMessageAt ?? '').localeCompare(a.lastMessageAt ?? '') || b.id.localeCompare(a.id));
    const { cursor: _cursor, ...criteria } = parsed;
    const fingerprint = createHash('sha256').update(JSON.stringify(criteria)).digest('hex');
    let after: { hash: string; id: string; t: string } | undefined;
    if (parsed.cursor) {
      try {
        after = z.object({ hash: z.string(), id: z.string(), t: z.string() }).strict().parse(JSON.parse(Buffer.from(parsed.cursor, 'base64url').toString('utf8')));
        if (after.hash !== fingerprint) throw new Error();
      } catch { throw httpError(400, 'Invalid archive page cursor.'); }
    }
    const remaining = after ? items.filter(item => (item.lastMessageAt ?? '') < after!.t || ((item.lastMessageAt ?? '') === after!.t && item.id < after!.id)) : items;
    const page = remaining.slice(0, parsed.pageSize ?? 50);
    const last = page.at(-1);
    const hasNextPage = remaining.length > page.length;
    const previews = await archive.latestMessagePreviews({ ...dates, chatIds: page.map(item => item.id), includeExpired: false });
    const byChat = new Map(previews.map(preview => [preview.chatId, preview]));
    const avatarIds = [...new Set(page.flatMap(item => [item.id, chats.find(chat => chat.chatId === item.id)?.communityChatId ?? ''].filter(Boolean)))];
    const avatars = await archive.conversationAvatarDataUrls(avatarIds, true);
    const enriched = page.map(item => {
      const preview = byChat.get(item.id);
      const avatarDataUrl = avatars.get(item.id);
      const parent = chats.find(chat => chat.chatId === item.id)?.communityChatId;
      const enriched = { ...item, ...(avatarDataUrl ? { avatarDataUrl } : {}),
        ...(parent ? { community: { id: parent, avatarDataUrl: avatars.get(parent) } } : {}) };
      if (!preview) return enriched;
      const { searchDocumentId: _id, chatId: _chatId, ...lastMessage } = preview;
      return { ...enriched, lastMessage };
    });
    return { schemaVersion: 1, items: enriched, ...(parsed.includeGroupSummaries ? { groupSummaries: groups } : {}), pageInfo: { hasNextPage,
      nextCursor: hasNextPage && last ? Buffer.from(JSON.stringify({ hash: fingerprint, id: last.id, t: last.lastMessageAt ?? '' })).toString('base64url') : null } };
  }

  private async crewInboxAvatarArchive(context: SelectedRuntimeContext, crew?: Crew) {
    // Use the same bindings for the initial list and its thumbnail refresh. A fresh
    // service has no message lineage cached, and an avatar read should not load history.
    const lineage = await archiveLineage(this.db, context.runtimeBindingId);
    return this.chatArchiveForRuntime(context).forReadBindings([
      ...lineageBindings(lineage),
      ...(crew?.workers.map(worker => worker.bindingId) ?? [])
    ]);
  }

  private async crewInboxAvatars(input: z.infer<typeof actionSchemas.crewInboxAvatars>) {
    const crew = (await readCrews(this.db)).crews.find(candidate => candidate.id === input.crewId);
    const context = await this.runtimeContextFromBody({ runtimeBindingId: crew?.employerBindingId ?? input.crewId });
    const archive = await this.crewInboxAvatarArchive(context, crew);
    const photos = await archive.conversationAvatarDataUrls(input.chatIds, true);
    return [...new Set(input.chatIds)].map(id => ({ id, avatarDataUrl: photos.get(id) }));
  }

  private async resolveCrewInbox(crewId: string) {
    const database = await this.databaseStatus();
    if (!database.ok) throw httpError(503, 'Chat archive storage is unavailable.');
    const directory = await readCrews(this.db);
    const crew = directory.crews.find(candidate => candidate.id === crewId);
    const employer = crew?.employerBindingId ?? crewId;
    const context = await this.runtimeContextFromBody({ runtimeBindingId: employer });
    return { crew, employer, context, archiveCrew: crewRoleOf(directory, employer)?.crew };
  }

  private async crewArchiveReader(context: SelectedRuntimeContext, crew?: Crew, pool?: string[]) {
    // Applied transfers and the actual archive roster together determine the scope.
    // Read them before sharing either archive ownership resolution or message counts.
    const transfers = await this.db.unitAccountTransfer.findMany({
      where: { status: 'applied', appliedAt: { not: null } },
      select: { id: true, appliedAt: true },
      orderBy: { id: 'asc' }
    });
    const key = JSON.stringify([context.runtimeBindingId, context.whatsAppAccountId, context.whatsAppSessionId,
      crew?.id, crew?.employerBindingId, crew?.workers.map(worker => worker.bindingId), transfers, pool]);
    const service = await this.crewArchiveReaders.get(key, async () => this.chatArchiveForRuntime(context, undefined, pool));
    return { key, service };
  }

  async operatorChatNotificationBindings(): Promise<string[]> {
    const bindings = await this.db.runtimeBinding.findMany({
      where: { account: { retiredAt: null } }, select: { id: true }
    });
    return bindings.map(binding => binding.id);
  }

  async crewInboxEventBindings(crewId: string): Promise<string[]> {
    const { crew, context } = await this.resolveCrewInbox(crewId);
    return [context.runtimeBindingId, ...(crew?.workers.map(worker => worker.bindingId) ?? [])];
  }

  async unitMenu(input: unknown, operatorId: string) {
    const query = z.object({ selected: z.string().max(256).optional(), chatId: z.string().max(256).optional(),
      binding: z.string().max(256).optional() }).strict().parse(input);
    const selected = query.selected || (query.chatId ? undefined : (await this.operatorChoices(operatorId) as Record<string,string>).unit);
    return unitMenu(this.db, { ...query, selected });
  }

  private async inboxScope(id: string | undefined, crewId: string) {
    if (!id) return;
    const { units, threads, all } = await unitIndex(this.db);
    const unit = units.get(id);
    if (!unit || unit.crewId !== crewId) throw httpError(409, 'Unit responsibility changed. Refresh the unit list.');
    const active = unit.bindings;
    const history = [...(threads.linkedHistory.get(id) ?? [])].filter(b => all.includes(b) && !active.includes(b));
    const bindings = [...active, ...history];
    return { bindings, active, includes: (chat: import('./crewInboxContract').InboxChat) => threads.contains(unit, chat),
      search: threads.searchKeys(unit, bindings) };
  }

  async operatorMessageSearch(input: unknown) {
    const query = z.object({
      crewId: z.string().trim().min(1).max(200),
      query: z.string().trim().min(2).max(200),
      managementUnit: z.string().min(1).max(256).optional(),
      chatId: operatorChatIdSchema.optional(),
      viewerBindingId: z.string().trim().min(1).max(200).optional(),
      cursor: z.string().regex(/^[A-Za-z0-9_-]+$/u).max(512).optional()
    }).strict().refine(value => !value.viewerBindingId || value.chatId).parse(input);
    const { crew, context, archiveCrew } = await this.resolveCrewInbox(query.crewId);
    const scope = await this.inboxScope(query.managementUnit, query.crewId);
    const bindings = scope?.bindings ?? [context.runtimeBindingId, ...(crew?.workers.map(worker => worker.bindingId) ?? [])];
    if (query.viewerBindingId && !bindings.includes(query.viewerBindingId)) {
      throw httpError(403, 'The sender is outside this crew.');
    }
    const cursor = decodeMessageSearchCursor(query.cursor);
    const { service } = await this.crewArchiveReader(context, archiveCrew, scope?.bindings);
    return service.operatorMessageSearch({
      unitFilter: scope?.search,
      query: query.query, bindings, chatId: query.chatId, viewer: query.viewerBindingId, cursor
    });
  }

  /** `crew.inbox`: the crew's list, its archive read from the employer's crew perspective (gaps filled from members). */
  private async crewInbox(input: z.infer<typeof actionSchemas.crewInbox>, operatorId?: string) {
    const { crew, employer, context, archiveCrew } = await this.resolveCrewInbox(input.crewId);
    const scope = await this.inboxScope(input.managementUnit, input.crewId);
    const allowed = scope?.bindings ?? [employer,...(crew?.workers.map(w=>w.bindingId)??[])];
    if(input.exclusiveBindingId && !(scope?.active ?? allowed).includes(input.exclusiveBindingId))
      throw httpError(403,'Choose a bot in this crew.');
    if (input.focusBindingId && (!input.chatId || !allowed.includes(input.focusBindingId))) {
      throw httpError(403, 'Choose a sender from the chat’s crew.');
    }
    const { key, service } = await this.crewArchiveReader(context, archiveCrew, scope?.bindings);
    const counts = this.crewInboxCounts.get(key, () => service.inboxMessageCounts());
    let headIds = new Map<string, string>();
    const archive: InboxArchive = {
      chats: async () => {
        const [messageCounts, chats] = await Promise.all([counts, service.inboxChatHeads()]);
        headIds = new Map(chats.map(row => [row.threadBindingId ? row.threadBindingId+'|'+row.chatId : row.chatId, row.searchDocumentId]));
        return chats.map(chat => ({ ...chat, messageCount: messageCounts.get(chat.threadBindingId ? chat.threadBindingId + '|' + chat.chatId : chat.chatId) ?? 1 }));
      },
      previews: async chatIds => {
        const rows = await service.inboxMessagePreviews(chatIds.flatMap(id => headIds.has(id) ? [headIds.get(id)!] : []));
        const keys=new Map(chatIds.map(id=>[headIds.get(id),id]));
        return new Map(rows.map(({ searchDocumentId, chatId, ...preview }) => [keys.get(searchDocumentId) ?? chatId, preview]));
      },
      avatars: async chatIds => {
        const avatarArchive = await this.crewInboxAvatarArchive(context, crew);
        return avatarArchive.conversationAvatarDataUrls(chatIds);
      },
      listState: (chats, includeUnread) => readInboxListState(this.db, chats, includeUnread),
      accountFacts: (chats, includeUnread) => readInboxAccountFacts(this.db, chats, includeUnread)
    };
    const page = await crewInbox(this.db, input, { scope, archive, organization: (ids, listKey) => readInboxOrganization(this.db, this.inboxContactBlocks, ids, listKey), relations: (facts, groups) => pluginHistoricalRelationships(this.db, facts, groups,
      (pluginId, operation, payload) => this.invokePluginConsoleOperation(pluginId, operation, { ...payload, runtimeBindingId: employer },
        { runtimeBindingId: employer }, 'operator', 'read')) });
    const visible = page.items.flatMap(item => item.type === 'community' ? [item.community] : []);
    const focusCommunity = page.focus?.chat.kind === 'community' ? page.focus.community : undefined;
    if (focusCommunity) visible.push(focusCommunity);
    // Children in the page and the unfiltered focused block share their row objects.
    const directories = new Map(visible.map(block => [block.unitId, block]));
    for (const [unitId, block] of directories) {
      if (!unitId || !block.children.length) continue;
      const rootId = block.root.id.replace(/^heading:/, '');
      const runtimeBindingId = block.root.defaultSender ?? employer;
      const assignments = await this.communitySections(runtimeBindingId, rootId, block.children.map(chat => chat.id), unitId);
      for (const chat of block.children) {
        const section = assignments.get(chat.id);
        if (section) chat.section = section;
      }
    }
    if (!operatorId) return page;
    const chats = page.items.flatMap(item => item.type === 'chat' ? [item.chat] :
      [item.community.root, ...item.community.children, ...item.community.former.flatMap(group => group.chats)])
      .filter(chat => chat.openable !== false);
    if (page.focus?.chat) chats.push(page.focus.chat);
    if (focusCommunity) chats.push(...focusCommunity.children, ...focusCommunity.former.flatMap(group => group.chats));
    const ids = [...new Set(chats.flatMap(chat => [chat.id, ...(chat.aliases ?? [])]))];
    const marks = await readComposerDraftMarks(this.db, operatorId, page.bots.map(bot => bot.bindingId), ids);
    const byChat = new Map<string, NonNullable<(typeof chats)[number]['drafts']>>();
    for (const mark of marks) {
      const entries = byChat.get(mark.chatId) ?? [];
      entries.push({ ...mark, updatedAt: mark.updatedAt.getTime() });
      byChat.set(mark.chatId, entries);
    }
    for (const chat of chats) {
      const drafts = [chat.id, ...(chat.aliases ?? [])].flatMap(id => byChat.get(id) ?? []);
      if (drafts.length) chat.drafts = drafts.filter(d=>!chat.threadBindingId || d.runtimeBindingId===chat.threadBindingId);
    }
    return page;
  }

  private async resolveArchiveViewer(context: SelectedRuntimeContext, requested?: string): Promise<string> {
    const viewerBindingId = requested ?? context.runtimeBindingId;
    if (viewerBindingId !== context.runtimeBindingId) {
      const crew = (await readCrews(this.db)).crews.find(candidate => candidate.employerBindingId === context.runtimeBindingId);
      if (!crew?.workers.some(worker => worker.bindingId === viewerBindingId)) {
        throw httpError(400, 'Choose a viewer from the archive’s crew.');
      }
    }
    return viewerBindingId;
  }

  private async archiveMessageReadContext(input: z.infer<typeof archiveMessageReadContextSchema>) {
    const context = await this.resolveRuntimeContext(input);
    if (!(await this.databaseStatus()).ok) throw httpError(503, 'Chat archive storage is unavailable.');
    const viewer = await this.resolveArchiveViewer(context, input.viewerBindingId);
    const perspective = conversationPerspective(input);
    if (perspective === 'account' && viewer !== context.runtimeBindingId) {
      throw httpError(400, 'Choose the account that owns this conversation.');
    }
    const archive = this.chatArchiveForRuntime(context, perspective);
    const actorArchive = viewer === context.runtimeBindingId && perspective === 'account' ? archive
      : this.chatArchiveForRuntime(viewer === context.runtimeBindingId ? context : await this.resolveRuntimeContext({ runtimeBindingId: viewer }), 'account');
    return { archive, actorArchive, viewer };
  }

  private async messageMarkAddresses(chatId: string) {
    const aliases = chatId.endsWith('@g.us') ? [] : await new IdentityAddressService(this.db).savedPrivateAddresses(chatId) ?? [];
    return chatAddresses({ chatId, aliases });
  }

  async chatArchivePinned(input: unknown) {
    const parsed = archiveMessageReadContextSchema.extend({ chatId: operatorChatIdSchema }).parse(input);
    const { archive, actorArchive, viewer } = await this.archiveMessageReadContext(parsed);
    const addresses = await this.messageMarkAddresses(parsed.chatId);
    const rows = await archive.operatorPinnedMessages(viewer, addresses);
    const previews = await actorArchive.messagePreviewsById({ searchDocumentIds: rows.map(row => row.previewId) });
    const byId = new Map(previews.map(preview => [preview.searchDocumentId, preview]));
    return { items: rows.flatMap(row => {
      const preview = byId.get(row.previewId);
      if (!preview) return [];
      return [{ id: row.id, senderName: preview.authorName,
        text: preview.text || chatArchiveMessageTypeLabel(preview.type), expiresAt: row.expiry.toISOString() }];
    }) };
  }

  async chatArchiveStarred(input: unknown) {
    const parsed = archiveMessageReadContextSchema.extend({ cursor: z.string().regex(/^[A-Za-z0-9_-]+$/u).max(1024).optional() }).parse(input);
    const cursor = decodeStarCursor(parsed.cursor);
    const { archive, actorArchive, viewer } = await this.archiveMessageReadContext(parsed);
    const addresses = parsed.chatId ? await this.messageMarkAddresses(parsed.chatId) : undefined;
    const rows = await archive.operatorStarredMessages(viewer, addresses, cursor);
    const page = rows.slice(0, starredPageSize);
    const last = page.at(-1);
    const previews = await actorArchive.messagePreviewsById({ searchDocumentIds: page.map(row => row.previewId) });
    const byId = new Map(previews.map(preview => [preview.searchDocumentId, preview]));
    return {
      items: page.flatMap(row => {
        const preview = byId.get(row.previewId);
        if (!preview) return [];
        return [{ id: row.id, chatId: parsed.chatId ?? preview.chatId, chatTitle: row.title || preview.chatId,
          senderName: preview.authorName, time: preview.sentAt, text: preview.text || chatArchiveMessageTypeLabel(preview.type) }];
      }),
      nextCursor: rows.length > starredPageSize && last ? Buffer.from(JSON.stringify({
        observedAt: last.observedAt.toISOString(), chatId: last.chatId, stanzaId: last.stanzaId, fromMe: last.fromMe
      } satisfies StarCursor)).toString('base64url') : null
    };
  }

  async chatArchiveReactions(input: unknown) {
    const parsed = archiveMessageReadContextSchema.extend({ chatId: operatorChatIdSchema, messageId: z.string().min(1).max(160) }).parse(input);
    const { archive, actorArchive, viewer } = await this.archiveMessageReadContext(parsed);
    const [selected] = await archive.operatorDeliveryMessages(parsed.chatId, [parsed.messageId]);
    if (!selected) throw httpError(404, 'Archived message was not found.');
    const addresses = await this.messageMarkAddresses(parsed.chatId);
    const source = await this.findOperatorMessage(viewer, parsed.chatId, selected.waMsgId, addresses);
    if (!source || await isArchivedMessageRevoked(this.db, { runtimeBindingId: viewer, addresses, waMsgId: source.waMsgId, fromMe: source.fromMe })) {
      throw httpError(404, 'Archived message was not found.');
    }
    const own = await readRuntimeAccountIdentityMatcher(this.db, [viewer]);
    const groups = await actorArchive.operatorReactionPeople(viewer, addresses, source.waMsgId, own);
    const avatars = groups.some(group => group.people.some(person => person.avatarRef))
      ? await archive.avatarDataUrlUpdates(parsed.chatId, [parsed.messageId], actorArchive, 128 * 1024) : new Map<string, string>();
    const byToken = new Map([...avatars].map(([identity, data]) => [archiveAvatarToken(identity), data]));
    return { groups: groups.map(group => ({ emoji: group.emoji, people: group.people.map(person => ({
      ...person, avatarDataUrl: person.avatarRef ? byToken.get(person.avatarRef) ?? undefined : undefined
    })) })) };
  }

  async chatArchiveDelivery(input: unknown) {
    const parsed = chatArchiveDeliveryInputSchema.parse(input);
    const context = await this.resolveRuntimeContext(parsed);
    const viewer = await this.resolveArchiveViewer(context, parsed.viewerBindingId);
    const perspective = conversationPerspective(parsed);
    const archive = perspective === 'account' ? this.chatArchiveForRuntime(context, perspective)
      : (await this.crewArchiveReader(context, crewRoleOf(await readCrews(this.db), context.runtimeBindingId)?.crew)).service;
    if (parsed.avatars) {
      const crew = parsed.viewerBindingId ? crewRoleOf(await readCrews(this.db), context.runtimeBindingId)?.crew : undefined;
      const avatarReader = crew ? await this.crewInboxAvatarArchive(context, crew) : archive;
      const avatars = await archive.avatarDataUrlUpdates(parsed.chatId, parsed.messageIds.slice(0, 100), avatarReader,
        MAX_EMBEDDED_AVATAR_DATA_URL_CHARS);
      return Object.fromEntries([...avatars].map(([identity, data]) => [archiveAvatarToken(identity), data]));
    }
    const messages = await archive.operatorDeliveryMessages(parsed.chatId, parsed.messageIds);
    const owned = await archiveOwnedMessages(this.db, viewer, messages);
    const delivery = Object.fromEntries(await transcriptDelivery(this.db, viewer, messages.filter(message => owned.has(message.searchDocumentId))));
    if (!parsed.includeMarks || !parsed.viewerBindingId) return delivery;
    const addresses = await this.messageMarkAddresses(parsed.chatId);
    const now = new Date();
    const targets = messages.map(message => ({ ...message, fromMe: owned.has(message.searchDocumentId) }));
    const polls = targets.filter(message => ['poll', 'poll_creation'].includes(message.messageType));
    const [marks, votes] = await Promise.all([
      readTranscriptMessageMarks(this.db, viewer, addresses, targets, now),
      readTranscriptPollVotes(this.db, viewer, addresses, polls, now)
    ]);
    return {
      delivery,
      marks: Object.fromEntries(messages.map(({ searchDocumentId }) =>
        [searchDocumentId, marks.get(searchDocumentId) ?? { starred: false, pinExpiresAt: null }])),
      pollSelections: Object.fromEntries(polls.map(({ searchDocumentId }) => {
        const vote = votes.get(searchDocumentId);
        return [searchDocumentId, !vote?.removed && vote?.payload.kind === 'poll_vote' ? vote.payload.selectedOptions : []];
      }))
    };
  }

  async chatArchiveView(input: unknown = {}) {
    const parsed = chatArchiveViewInputSchema.parse(input);
    const context = await this.resolveRuntimeContext(parsed);
    const viewerBindingId = await this.resolveArchiveViewer(context, parsed.viewerBindingId);
    const archive = this.chatArchiveForRuntime(context, conversationPerspective(parsed));
    const { locale } = parsed;
    const criteria = { chatId: parsed.chatId, query: parsed.query,
      since: parsed.since ? parseIsoDate(parsed.since, 'since') : undefined,
      until: parsed.until ? parseIsoDate(parsed.until, 'until') : undefined };
    if (parsed.messageId && (!parsed.viewerBindingId || parsed.mediaOnly)) throw httpError(400, 'Choose an operator transcript viewer.');
    const page = parsed.messageId ? {
      items: [{ searchDocumentId: parsed.messageId }],
      pageInfo: { asOf: new Date(), nextCursor: null, hasNextPage: false, previousCursor: null, hasPreviousPage: false }
    } : await archive.listMessagePage({ ...criteria, mediaOnly: parsed.mediaOnly,
      order: parsed.order ?? 'desc', pageSize: parsed.pageSize, cursor: parsed.cursor,
      snapshotAt: parsed.snapshot ? new Date(parsed.snapshot) : undefined, includeAuthorIdentities: false,
      bodyPreviewCharacters: 420,
      ...(parsed.includeTimelineEvents ? { includeTimelineEventTargets: true, includeLiveArrivals: true } : {}) });
    const loaded = await archive.getMessageDetails({
      chatId: parsed.chatId, searchDocumentIds: page.items.map(item => item.searchDocumentId), includeExpired: false,
      ...(parsed.viewerBindingId && !parsed.mediaOnly ? { includeAlbumParents: true } : {}),
      snapshotAt: new Date(page.pageInfo.asOf),
      stateAsOf: new Date(Math.min(new Date(page.pageInfo.asOf).getTime(), parsed.until ? parseIsoDate(parsed.until, 'until').getTime() - 1 : Infinity))
    });
    const byId = new Map(loaded.map(detail => [detail.searchDocumentId, detail]));
    const projected = page.items.flatMap(item => { const detail = byId.get(item.searchDocumentId); return detail ? [detail] : []; });
    // Operator-only deletion receipts are looked up by JobRecord_pkey for this bounded page.
    const deletionId = (id: string) => operatorArchiveDeleteId(viewerBindingId, parsed.chatId, id);
    const deleted = new Set(parsed.viewerBindingId && projected.length ? (await this.db.jobRecord.findMany({
      where: { id: { in: projected.map(row => deletionId(row.waMsgId)) }, status: 'COMPLETED' }, select: { id: true }
    })).map(job => job.id) : []);
    const details = projected.flatMap(row => {
      if (!deleted.has(deletionId(row.waMsgId))) return [row];
      if (parsed.mediaOnly) return [];
      const tombstone = { ...row, messageType: 'message_deleted', bodyText: locale === 'pt-PT' ? 'Mensagem eliminada' : 'Message deleted',
        hasMedia: false, media: [], mentions: [], reactions: [], objectStateEvents: [], replyTo: undefined,
        archiveContent: undefined, objectView: undefined, payload: undefined };
      delete tombstone.nativeContent;
      delete tombstone.formState;
      return [tombstone];
    });
    if (parsed.messageId && !details.length) throw httpError(404, 'Archived message was not found.');
    const replyDocumentIds = await archive.resolveMessageDocumentIds({
      chatId: parsed.chatId,
      waMsgIds: details.flatMap(detail => detail.replyTo ? [detail.replyTo.messageId] : []),
      snapshotAt: new Date(page.pageInfo.asOf)
    });
    const states=await formStates(this.db,context.runtimeBindingId,parsed.chatId,details.filter(d=>!d.fromMe && d.nativeContent?.kind==='form-offer').map(d=>d.waMsgId));
    const renderedDetails = details.map(detail => {
      if(states.has(detail.waMsgId)) detail={...detail,formState:states.get(detail.waMsgId)};
      if (!detail.replyTo) return detail;
      const messageId = replyDocumentIds.get(detail.replyTo.messageId);
      return messageId ? { ...detail, replyTo: { ...detail.replyTo, messageId } } : detail;
    });
    const exporter = new ChatArchiveExportService(archive, this.chatArchiveAccessForRuntime(context));
    const [chat] = await archive.listChats({ chatIds: [parsed.chatId], includeExpired: false });
    const crew = parsed.viewerBindingId ? crewRoleOf(await readCrews(this.db), context.runtimeBindingId)?.crew : undefined;
    const avatarReader = crew ? await this.crewInboxAvatarArchive(context, crew) : archive;
    const avatarDataUrls = await avatarReader.avatarDataUrlsForMessages(renderedDetails, {
      maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS, prioritizeMessageOrder: true
    });
    const accountMatcher = parsed.viewerBindingId && !parsed.mediaOnly && renderedDetails.length
      ? await readRuntimeAccountIdentityMatcher(this.db, [viewerBindingId]) : undefined;
    const embeddedOwnMessageIds = await archiveOwnedMessages(this.db, viewerBindingId, renderedDetails, accountMatcher);
    const operatorDelivery = parsed.mediaOnly ? undefined
      : await transcriptDelivery(this.db, viewerBindingId, renderedDetails.filter(message => embeddedOwnMessageIds.has(message.searchDocumentId)));
    const operatorRowState = parsed.viewerBindingId && !parsed.mediaOnly ? await this.operatorTranscriptRowState(
      viewerBindingId, parsed.chatId, renderedDetails, embeddedOwnMessageIds, accountMatcher
    ) : undefined;
    const outboxAddresses = new Set([parsed.chatId, ...renderedDetails.map(detail => detail.chatId)]);
    const albumChatIds = new Set([parsed.chatId]);
    if (parsed.viewerBindingId && !parsed.mediaOnly && embeddedOwnMessageIds.size && !parsed.chatId.endsWith('@g.us')) {
      const aliases = await new IdentityAddressService(this.db).savedPrivateAddresses(parsed.chatId) ?? [];
      for (const id of chatAddresses({ chatId: parsed.chatId, aliases })) {
        outboxAddresses.add(id);
        albumChatIds.add(id);
      }
    }
    const outbox = parsed.viewerBindingId && !parsed.mediaOnly && embeddedOwnMessageIds.size ? await this.db.outboxMessage.findMany({
      where: { runtimeBindingId: viewerBindingId, chatId: { in: [...outboxAddresses] }, operatorPrincipalId: { not: null },
        OR: [{ status: { in: ['PENDING', 'RETRYING'] } },
          { status: 'FAILED', createdAt: { gte: new Date(Date.now() - pendingMessageRetentionMs) } },
          { sentAt: { gte: new Date(Date.now() - 3 * 60_000) } }] },
      select: { runtimeBindingId: true, chatId: true, payloadJson: true, providerMessageId: true },
      orderBy: { createdAt: 'desc' }, take: 70
    }) : [];
    const requestsByChat = new Map<string, { messages: Map<string, string>; albumParents: Map<string, string> }>();
    const operatorMessageContexts = new Map(renderedDetails.map(detail => {
      const fromMe = embeddedOwnMessageIds.has(detail.searchDocumentId);
      const providerKey = archiveMessageKey(detail.chatId, detail.waMsgId);
      let requests = requestsByChat.get(detail.chatId);
      if (fromMe && !requests) {
        requests = {
          messages: operatorEchoRequests(outbox, detail.chatId),
          albumParents: operatorAlbumEchoRequests(outbox, detail.chatId, { runtimeBindingId: viewerBindingId, chatIds: albumChatIds })
        };
        requestsByChat.set(detail.chatId, requests);
      }
      const albumParent = detail.messageType === 'image' || detail.messageType === 'video' ? detail.albumParentStanzaId : undefined;
      const requestId = fromMe ? requests?.messages.get(providerKey) ??
        (albumParent ? requests?.albumParents.get(albumParent) : undefined) : undefined;
      return [detail.searchDocumentId, {
        providerMessageId: detail.waMsgId, providerKey, requestId, fromMe,
        senderName: detail.authorIdentity?.displayName || (detail.fromMe ? 'This account' : 'Unknown participant'),
        sender: detail.authorIdentity?.referenceWid || detail.authorWid || undefined
      }] as const;
    }));
    const document = await exporter.exportAuthorizedMessages({
      avatarDataUrls, embeddedOwnMessageIds, operatorDelivery, operatorRowState,
      chatId: parsed.chatId, chatTitle: chat?.chatDisplayName || chat?.groupDisplayName || parsed.chatId,
      format: 'html', messages: renderedDetails,
      operatorMessageContexts,
      presentation: 'embedded', order: parsed.order ?? 'desc', locale, maxBytes: 50 * 1024 * 1024,
      mediaBrowser: parsed.mediaOnly, deferredMedia: parsed.deferredMedia, offerStickerSend: false, generatedAt: new Date(page.pageInfo.asOf),
      ...(parsed.includeTimelineEvents && criteria.since ? {
        liveEventTargets: true,
        transcriptSince: criteria.since,
        ...(criteria.until ? { transcriptUntil: criteria.until } : {})
      } : {})
    });
    const [total, mediaTotal] = await Promise.all([
      parsed.messageId ? 1 : archive.countMessages({ ...criteria, mediaOnly: parsed.mediaOnly, snapshotAt: page.pageInfo.asOf }),
      parsed.includeMediaTotal ? archive.countMessages({ ...criteria, mediaOnly: true, snapshotAt: page.pageInfo.asOf }) : undefined,
    ]);
    const body = { schemaVersion: 1 as const, html: document.buffer.toString('utf8'), total,
      ...(mediaTotal !== undefined ? { mediaTotal } : {}), pageInfo: {
      nextCursor: page.pageInfo.nextCursor, hasNextPage: page.pageInfo.hasNextPage,
      previousCursor: page.pageInfo.previousCursor, hasPreviousPage: page.pageInfo.hasPreviousPage,
      snapshot: new Date(page.pageInfo.asOf).toISOString() } };
    return parsed.deferredMedia ? browserArchivePage(body, renderedDetails, parsed.knownRevision) : body;
  }

  private async operatorTranscriptRowState(viewer: string, chatId: string,
    messages: Awaited<ReturnType<ChatArchiveService['getMessageDetails']>>, owned: ReadonlySet<string>,
    accountMatcher: Awaited<ReturnType<typeof readRuntimeAccountIdentityMatcher>> | undefined) {
    const now = new Date();
    const addresses = await this.messageMarkAddresses(chatId);
    const targets = messages.map(message => ({ ...message, fromMe: owned.has(message.searchDocumentId) }));
    const [marks, votes] = await Promise.all([
      readTranscriptMessageMarks(this.db, viewer, addresses, targets, now),
      readTranscriptPollVotes(this.db, viewer, addresses, targets.filter(message => message.payload?.kind === 'poll'), now)
    ]);
    return new Map(messages.map(message => {
      const documentId = message.searchDocumentId;
      let poll: OperatorPollCard | undefined;
      if (message.payload?.kind === 'poll') {
        const { options, selectableOptionsCount, endsAt } = message.payload.poll;
        const vote = votes.get(documentId);
        const state = pollStateAt(vote ? [vote] : [], now, options);
        const selected = new Set(state.options.filter(option => option.voteCount > 0).map(option => option.id));
        poll = { maximum: selectableOptionsCount, closed: Boolean(endsAt && new Date(endsAt) <= now),
          options: new Map(options.map(option => [option.id, { name: option.name, selected: selected.has(option.id) }])) };
      }
      const ownReaction = message.reactions
        .filter(reaction => !reaction.removed && reaction.emoji
          && accountMatcher?.(reaction.reactorIdentity?.identityId, [reaction.reactorWid]))
        .reduce<typeof message.reactions[number] | undefined>((latest, reaction) =>
          !latest || reaction.timestamp > latest.timestamp ? reaction : latest, undefined)?.emoji;
      const deleted = ['message_deleted', 'revoked'].includes(message.messageType);
      return [documentId, { documentId, marks: !deleted && marks.get(documentId) || { starred: false, pinExpiresAt: null }, poll, ownReaction }] as const;
    }));
  }

  async chatArchiveMessageLocation(input: unknown) {
    const parsed = chatArchiveLocationInputSchema.parse(input);
    const context = await this.resolveRuntimeContext(parsed);
    const archive = this.chatArchiveForRuntime(context, conversationPerspective(parsed));
    const viewer = parsed.viewerBindingId ? await this.resolveArchiveViewer(context, parsed.viewerBindingId) : undefined;
    const locate = (messageId: string) => archive.locateMessagePage({ chatId: parsed.chatId, messageId,
      ...(parsed.order ? { order: parsed.order } : {}), ...(parsed.pageSize ? { pageSize: parsed.pageSize } : {}) });
    let result = await locate(parsed.messageId);
    if (!result && viewer && parsed.chatId.endsWith('@g.us')) {
      const actor = viewer === context.runtimeBindingId ? context : await this.resolveRuntimeContext({ runtimeBindingId: viewer });
      const detail = await this.chatArchiveForRuntime(actor, 'account').getMessageDetail({
        chatId: parsed.chatId, searchDocumentId: parsed.messageId, includeActivity: false
      });
      if (detail) {
        const stanza = parseSerializedWhatsAppMessageId(detail.waMsgId)?.stanzaId ?? detail.waMsgId;
        const copies = [detail.waMsgId, `true_${parsed.chatId}_${stanza}`, `false_${parsed.chatId}_${stanza}`];
        const ids = await archive.resolveMessageDocumentIds({ chatId: parsed.chatId, waMsgIds: copies });
        const id = copies.map(copy => ids.get(copy)).find(Boolean);
        if (id) result = await locate(id);
      }
    }
    if (!result) throw httpError(404, 'Archived message is unavailable.');
    return result;
  }

  async chatArchivePageLocation(input: unknown) {
    const parsed = chatArchivePageLocationInputSchema.parse(input);
    const context = await this.resolveRuntimeContext(parsed);
    return this.chatArchiveForRuntime(context, conversationPerspective(parsed)).locatePage({
      chatId: parsed.chatId,
      page: parsed.page,
      mediaOnly: parsed.section === 'media',
      ...(parsed.query ? { query: parsed.query } : {}),
      ...(parsed.since ? { since: parseIsoDate(parsed.since, 'since') } : {}),
      ...(parsed.until ? { until: parseIsoDate(parsed.until, 'until') } : {}),
      ...(parsed.order ? { order: parsed.order } : {}),
      ...(parsed.pageSize ? { pageSize: parsed.pageSize } : {}),
      ...(parsed.snapshot ? { snapshotAt: new Date(parsed.snapshot) } : {})
    });
  }

  async chatArchiveMessages(input: unknown = {}) {
    const parsed: ChatArchiveMessagesInput = chatArchiveMessagesInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      throw httpError(503, 'Chat archive storage is unavailable.');
    }
    const archive = this.chatArchiveForRuntime(context, conversationPerspective(parsed));
    const page = await archive.listMessagePage({
      bodyPreviewCharacters: 420,
      order: parsed.order ?? 'desc',
      ...(parsed.chatId ? { chatId: parsed.chatId } : {}),
      ...(parsed.query ? { query: parsed.query } : {}),
      ...(parsed.authorWid ? { authorWid: parsed.authorWid } : {}),
      ...(parsed.since ? { since: parseIsoDate(parsed.since, 'since') } : {}),
      ...(parsed.until ? { until: parseIsoDate(parsed.until, 'until') } : {}),
      ...(parsed.pageSize ? { pageSize: parsed.pageSize } : {}),
      ...(parsed.cursor ? { cursor: parsed.cursor } : {})
    });
    const headPoll = parsed.pageSize === 1 && !parsed.cursor && !parsed.query && (parsed.order ?? 'desc') === 'desc' && Boolean(parsed.chatId);
    if (!headPoll || !parsed.chatId) return page;
    const head = page.items[0];
    const activity = await archive.latestChatActivity({
      chatId: parsed.chatId,
      resolveChatAliases: true,
      ...(head ? { message: { id: head.searchDocumentId, at: head.timestamp } } : {})
    });
    return activity ? { ...page, activity } : page;
  }

  async chatArchiveMessageDetail(input: unknown = {}) {
    const parsed: ChatArchiveMessageDetailInput = chatArchiveMessageDetailInputSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    const database = await this.databaseStatus();
    if (!database.ok) {
      throw httpError(503, 'Chat archive storage is unavailable.');
    }
    const message = await this.chatArchiveForRuntime(context, conversationPerspective(parsed)).getMessageDetail({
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
    const exporter = new ChatArchiveExportService(this.chatArchiveForRuntime(context, conversationPerspective(parsed)), this.chatArchiveAccessForRuntime(context));
    const linkedMediaUrlForId = parsed.disposition === 'inline' && format === 'html'
      ? (mediaId: string) => operatorConsoleArchiveMediaUrl(mediaId, context.runtimeBindingId, conversationPerspective(parsed))
      : undefined;
    const document = await exporter.exportChat({
      actorWid: this.operatorConsoleActorWid,
      chatId: parsed.chatId,
      format,
      locale: parsed.locale,
      ...(parsed.query ? { query: parsed.query } : {}),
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
    this.crewInboxCounts.clear();
    this.crewArchiveReaders.clear();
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
    const download = await this.chatArchiveForRuntime(context, parsed.perspective).getMediaDownload(parsed.mediaId);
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

  private async invokePluginConsoleOperation(
    pluginId: string, name: string, payload: unknown, selection: unknown = payload,
    authorization: PluginConsoleOperationDeclaration['authorization'] = 'operator', access?: 'read'
  ): Promise<unknown> {
    const runtime = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(selection ?? {}));
    const loaded = await this.pluginStore.consolePlugin(pluginId, runtime);
    if (!loaded) throw httpError(404, 'The requested plugin is not installed for this console.');
    return this.invokeLoadedPluginConsoleOperation(loaded, runtime, `${pluginId}.${name}`, payload, authorization, access);
  }

  /**
   * The shared console route for plugin operations: any installed plugin's declared operator operation, by name,
   * with no plugin-specific host code. The plugin validates the payload; GET reaches read operations only.
   */
  async chatSurfaces(input: unknown): Promise<ChatSurfaces> {
    const query = chatSurfaceTarget.parse(input);
    const runtime = await this.resolveRuntimeContext(query);
    const { contexts, plugins } = await discoverChatSurfaces(this.db, runtime, query.chatId);
    const settingsSections: ChatSurfaceSettingsSection[] = [];
    const panels: NonNullable<ChatSurfaces['panels']> = [];
    const composerTools: ChatSurfaces['composerTools'] = [];
    const url = (path: string, context: SurfaceContext, extra?: Record<string, string>) =>
      path + '?' + new URLSearchParams({ runtimeBindingId: runtime.runtimeBindingId, profileId: context.profileId, ...extra });
    for (const { manifest, contexts: available, preferred } of plugins) {
      const { pluginId, name: pluginName, operatorConsole: metadata } = manifest;
      const toolLinks = (toolId: string, context: SurfaceContext) => url(pluginExtensionPath(pluginId, toolId), context, {
        target: context.target, targetId: query.chatId, targetLabel: context.chatLabel ?? (context.target === 'person' ? query.chatId : context.label),
        ...(context.target === 'person' ? { contextKey: context.key } : {})
      });
      const usedTools = new Set<string>();
      for (const slot of metadata.chatPanels ?? []) {
        const extensionId = consoleExtensionId(slot);
        if (extensionId && available.some(ctx => slot.targets.includes(ctx.target))) usedTools.add(extensionId);
        const choices = available.filter(ctx => slot.targets.includes(ctx.target) && (!slot.inherit || ctx.parentChatId));
        if (!choices.length) continue;
        if (slot.availableOperation) {
          const enabled = await Promise.all(choices.map(context => this.readChatContribution(pluginId, slot.availableOperation!, runtime, context, {})
            .then(value => z.object({ available: z.literal(true) }).safeParse(value).success).catch(() => false)));
          for (let i = choices.length - 1; i >= 0; --i) if (!enabled[i]) choices.splice(i, 1);
          if (!choices.length) continue;
        }
        const stateOperation = metadata.panels.find(panel => panel.id === slot.panelIds[0])?.stateOperation;
        panels.push({ pluginId, pluginName, id: slot.id, title: slot.title, order: slot.order, placement: slot.placement, ...panelTask(slot),
          ...(slot.inherit ? { inherit: true } : {}),
          ...(slot.visibleWhen ? { visibleWhen: slot.visibleWhen } : {}),
          controlIds: slot.paths.map(path => metadata.controls.find(control => control.path === path)?.id ?? `plugin.${pluginId}.${path}`),
          panelIds: slot.panelIds.map(id => `plugin.${pluginId}.${id}`),
          ...(extensionId ? { extensionId, toolId: extensionId } : {}), ...(stateOperation ? { stateOperation } : {}),
          ...(slot.messageOperation ? { messageLookup: true } : {}),
          contexts: choices.map(({key, label, profileId, target, parentChatId}) => ({key, label, profileId, target, ...(parentChatId ? {parentChatId} : {})})),
          ...(preferred && choices.includes(preferred) ? { preferredKey: preferred.key } : {}) });
      }
      for (const section of metadata.chatSettings ?? []) {
        const choices = available.filter(ctx => section.targets.includes(ctx.target));
        if (!choices.length) continue;
        const chosen = preferred && choices.includes(preferred) ? preferred : undefined;
        const makeChoice = (context: SurfaceContext) => {
          const links = [];
          const extensionId = consoleExtensionId(section);
          const extension = extensionId && consoleExtensions(metadata).find(item =>
            item.id === extensionId && item.targets.includes(context.target));
          if (extension && !panels.some(panel => panel.pluginId === pluginId && panel.toolId === extension.id)) {
            usedTools.add(extension.id);
            links.push({ label: `Open ${extension.label}`, href: toolLinks(extension.id, context) });
          }
          if (section.profileLink) links.push({ label: 'Configure in Bot Profiles', href: url(pluginSettingsPath(pluginId), context) });
          return { key: context.key, label: context.label, links };
        };
        settingsSections.push({ pluginId, pluginName, id: section.id, title: section.title, order: section.order,
          placement: section.placement, ...(section.task && { task: section.task }), rows: [], detail: { pluginId, sectionId: section.id, contextKey: chosen?.key ?? '' },
          contextChoices: choices.map(makeChoice) });
      }
      for (const tool of consoleExtensions(metadata)) {
        const choices = available.filter(ctx => tool.targets.includes(ctx.target));
        if (usedTools.has(tool.id) || !choices.length) continue;
        const chosen = choices.length === 1 ? choices[0] : preferred && choices.includes(preferred) ? preferred : undefined;
        settingsSections.push({ pluginId, pluginName, id: tool.id, title: tool.label, order: 100, placement: 'own', rows: [],
          ...(chosen ? { href: toolLinks(tool.id, chosen) } : {
            contextChoices: choices.map(context => ({ key: context.key, label: context.label,
              links: [{ label: `Open ${tool.label}`, href: toolLinks(tool.id, context) }] }))
          }) });
      }
      for (const tool of metadata.chatComposer ?? []) {
        const choices = available.filter(ctx => tool.targets.includes(ctx.target));
        if (!choices.length) continue;
        const chosen = choices.length === 1 ? choices[0] : preferred && choices.includes(preferred) ? preferred : undefined;
        composerTools.push({ pluginId, pluginName, id: tool.id, label: tool.label, icon: tool.icon, draftKind: tool.draftKind, ...(tool.placement ? { placement: tool.placement } : {}),
          ...(tool.description ? { description: tool.description } : {}),
          input: { type: 'object', properties: tool.fields },
          ...(tool.optionsOperation ? { hasOptions: true } : {}),
          ...(chosen ? { contextKey: chosen.key } : {}),
          ...(choices.length > 1 ? { contextChoices: choices.map(({ key, label }) => ({ key, label })) } : {}) });
      }
    }
    return { ...query, profileId: contexts.length === 1 ? contexts[0]!.profileId : null, composerTools, settingsSections, panels: panels.sort((a,b) => a.order - b.order) };
  }

  async chatSurfaceDetail(input: unknown, localOnly = false) {
    const query = chatSurfaceDetailQuery.parse(input);
    const runtime = await this.resolveRuntimeContext(query);
    const { plugins } = await discoverChatSurfaces(this.db, runtime, query.chatId, query.pluginId);
    const plugin = plugins[0];
    const section = plugin?.manifest.operatorConsole.chatSettings?.find(row => row.id === query.sectionId);
    const context = plugin?.contexts.find(ctx => ctx.key === query.contextKey);
    const requests = plugin?.manifest.operatorConsole.chatPanels?.find(slot => slot.placement === 'requests' && slot.id === query.sectionId);
    if (requests && context?.target === 'group' && requests.targets.includes(context.target)) {
      const state = plugin?.manifest.operatorConsole.panels.find(panel => panel.id === requests.panelIds[0]);
      if (!state) throw httpError(404, 'Admission policy unavailable.');
      const result = await this.readChatContribution(query.pluginId, state.stateOperation, runtime, context, {});
      const { requests: rows, managed } = z.object({ managed: z.boolean(), requests: z.array(z.object({
        wid: z.string().min(1).max(200), status: z.string().max(80)
      })).max(500) }).parse(result);
      const identities = await new IdentityAddressService(this.db).resolvePersistedStableIdentities(rows.map(row => row.wid));
      const aliases = new Map(identities.map(row => [row.wid, row.resolution?.aliases]));
      return { requests: rows.map(row => ({ ...row, managed, aliases: aliases.get(row.wid) ?? [] })) };
    }
    if (query.messageId && context) {
      const slot = plugin?.manifest.operatorConsole.chatPanels?.find(row => row.id === query.sectionId && row.targets.includes(context.target));
      if (!slot?.messageOperation) throw httpError(404, 'No message action in this chat.');
      const result = await this.readChatContribution(query.pluginId, slot.messageOperation, runtime, context, { messageId: query.messageId }, localOnly);
      return z.object({ rowId: z.string().min(1).max(256).nullable() }).parse(result);
    }
    if (!section || !context || !section.targets.includes(context.target)) throw httpError(404, 'This plugin summary is unavailable for the selected chat.');
    const result = await this.readChatContribution(query.pluginId, section.stateOperation, runtime, context, {});
    const parsed = chatSettingsSummarySchema.safeParse(result);
    if (!parsed.success) throw httpError(502, 'The plugin did not return a readable summary.');
    return parsed.data;
  }

  private async resolveChatDraft(query: z.infer<typeof chatSurfaceDraftTarget>) {
    const runtime = await this.resolveRuntimeContext(query);
    const { plugins } = await discoverChatSurfaces(this.db, runtime, query.chatId, query.pluginId);
    const plugin = plugins[0];
    const tool = plugin?.manifest.operatorConsole.chatComposer?.find(row => row.id === query.toolId);
    const context = plugin?.contexts.find(ctx => ctx.key === query.contextKey);
    if (!tool || !context || !tool.targets.includes(context.target)) throw httpError(404, 'This draft tool is unavailable for the selected chat.');
    return { runtime, tool, context };
  }

  async chatDraftOptions(input: unknown) {
    const query = chatSurfaceDraftTarget.parse(input);
    return this.readChatDraftOptions(query.pluginId, await this.resolveChatDraft(query));
  }

  private async readChatDraftOptions(pluginId: string, { runtime, tool, context }: Awaited<ReturnType<OperatorConsoleOperationsService['resolveChatDraft']>>): Promise<ChatComposerOptions> {
    if (!tool.optionsOperation) return { choices: {} };
    const result = await this.readChatContribution(pluginId, tool.optionsOperation, runtime, context, {});
    const parsed = chatComposerOptionsSchema.safeParse(result);
    if (!parsed.success || Object.keys(parsed.data.choices).some(name => tool.fields[name]?.type !== 'string')
      || Object.keys(parsed.data.defaults ?? {}).some(name => !tool.fields[name])) {
      throw httpError(502, 'The plugin did not return valid draft choices.');
    }
    return parsed.data;
  }

  async prepareChatDraft(input: unknown) {
    const query = chatSurfaceDraftRequest.parse(input);
    const selection = await this.resolveChatDraft(query);
    const { runtime, tool, context } = selection;
    const values = validateChatDraftInput(tool.fields, query.input);
    if (tool.optionsOperation) {
      const { choices } = await this.readChatDraftOptions(query.pluginId, selection);
      for (const [name, options] of Object.entries(choices)) {
        if (values[name] !== undefined && !options.some(option => option.value === values[name])) {
          throw httpError(409, 'Draft choices changed. Reopen the tool and choose a current option.');
        }
      }
    }
    const capabilities = await this.operatorCapabilities(query) as { canSend: boolean; messageKinds?: string[] };
    if (!capabilities.canSend || !capabilities.messageKinds?.includes(tool.draftKind)) {
      throw httpError(409, 'The selected account cannot send that type of message in this chat.');
    }
    const result = await this.readChatContribution(query.pluginId, tool.prepareOperation, runtime, context, values);
    const parsed = chatComposerDraftResultSchema.safeParse(result);
    if (!parsed.success || parsed.data.draft.kind !== tool.draftKind) throw httpError(502, 'The plugin did not return an editable draft of the requested type.');
    return parsed.data;
  }

  private async readChatContribution(pluginId: string, operation: string, runtime: SelectedRuntimeContext,
    context: SurfaceContext, input: Record<string, unknown>, localOnly = false) {
    const loaded = await this.pluginStore.consolePlugin(pluginId, runtime);
    if (!loaded || !await loaded.manager.isEnabled(pluginId, context.profileId)) throw httpError(404, 'This plugin is unavailable in the selected Bot Profile.');
    return this.invokeLoadedPluginConsoleOperation(loaded, runtime, `${pluginId}.${operation}`,
      { unitId: context.domainId, runtimeBindingId: runtime.runtimeBindingId, input }, 'operator', 'read', context, localOnly);
  }

  async availablePluginExtensionTargets(pluginId: string, toolId: string, input: unknown) {
    const query = selectedRuntimeSchema.extend({ profileId: z.string().min(1).max(160), target: consoleExtensionTargetSchema,
      search: z.string().trim().max(160).default(''), person: operatorChatIdSchema.max(200).optional() }).parse(input);
    const runtime = await this.resolveRuntimeContext(query);
    const loaded = await this.pluginStore.consolePlugin(pluginId, runtime);
    if (!loaded) throw httpError(404, 'Plugin unavailable.');
    if (query.target === 'person' && query.person) {
      // The exact person comes from the same directory lookup as the search, then is narrowed to their serving contexts.
      const people = await pluginExtensionTargets(this.db, runtime, pluginId, toolId, query.profileId, 'person', query.person,
        profileId => loaded.manager.isEnabled(pluginId, profileId));
      if (!people.some(person => person.id === query.person)) return [];
      const contexts = await chatToolContexts(this.db, runtime, query.person);
      return contexts.filter(ctx => ctx.profileId === query.profileId).map(ctx => ({ id: ctx.key, label: ctx.label }));
    }
    return pluginExtensionTargets(this.db, runtime, pluginId, toolId, query.profileId, query.target, query.search,
      profileId => loaded.manager.isEnabled(pluginId, profileId));
  }

  async pluginOperation(input: { pluginId: string; operation: string; access?: 'read'; payload: unknown }, runtime: { runtimeBindingId: string }) {
    return this.invokePluginConsoleOperation(input.pluginId, input.operation, input.payload, runtime, 'operator', input.access);
  }

  private async invokeLoadedPluginConsoleOperation(
    loaded: NonNullable<Awaited<ReturnType<PluginStoreService['consolePlugin']>>>, runtime: SelectedRuntimeContext,
    operationId: string, payload: unknown, authorization: PluginConsoleOperationDeclaration['authorization'], access?: 'read', toolContext?: ConsoleToolContext, localOnly = false
  ): Promise<unknown> {
    const config = this.configForRuntime(runtime);
    const fields = payload && typeof payload === 'object' && !Array.isArray(payload) ? payload as Record<string, unknown> : null;
    const pluginId = loaded.source.plugin.manifest.pluginId;
    const invocation = !toolContext && fields && ('consoleExtension' in fields || 'consoleTool' in fields) && authorization === 'operator'
      ? await resolvePluginExtensionInvocation(this.db, runtime, pluginId, operationId.slice(pluginId.length + 1), fields, profileId => loaded.manager.isEnabled(pluginId, profileId))
      : null;
    const tool = toolContext ?? invocation?.toolContext;
    const panel = !tool && fields?.unitId === '_target' && authorization === 'operator'
      ? await resolveSettingsPanel(this.db, runtime.runtimeBindingId, fields) : undefined;
    const unitId = tool
      ? tool.unitId ?? (['group', 'community', 'person'].includes(tool.target) ? tool.domainId : undefined)
      : panel?.unitId ?? (typeof fields?.unitId === 'string' ? fields.unitId : undefined);
    const profileId = tool?.profileId ?? panel?.profileId ?? (unitId
      ? await new UnitResolver(this.db, runtime.runtimeBindingId).profileForUnit(unitId) ?? undefined : undefined);
    const bound = { unitId, profileId };
    return executePluginConsoleOperation({ plugin: loaded.source.plugin,
      operationId, authorization, access, payload: invocation?.payload ?? panel?.payload ?? payload,
      createContext: async declaration => createPluginConsoleContext({
        tool, ...bound,
        db: this.db, manifest: loaded.source.plugin.manifest, declaration, runtime,
        databaseHome: loaded.manager.dataHomeFor(loaded.source.plugin, undefined, unitId),
        databaseRoot: config.PLUGIN_DATABASE_DIR, publicOrigin: this.operatorConsolePublicOrigin(), manager: loaded.manager,
        archive: {
          status: () => this.databaseStatus(),
          archive: {
            listChats: input => this.chatArchiveForRuntime(runtime).listChats(input),
            summarizeMessageTypes: input => this.chatArchiveForRuntime(runtime).summarizeMessageTypes(input),
            groupHistoryShareCandidates: input => this.chatArchiveForRuntime(runtime).groupHistoryShareCandidates(input)
          },
          exporter: { exportChatSet: input => new ChatArchiveExportService(
            this.chatArchiveForRuntime(runtime), this.chatArchiveAccessForRuntime(runtime)).exportChatSet(input) }
        },
        mediaStore: { read: mediaId => readPluginStoredMedia({
          rootDir: config.MEDIA_STORAGE_DIR, pluginId: loaded.source.plugin.manifest.pluginId, mediaId }) },
        localeFor: async unitId => {
          const i18n = new I18nService({ db: this.db, whatsAppAccountId: runtime.whatsAppAccountId });
          await i18n.loadInstalledLanguagePacks();
          return (await i18n.resolveUnitLocale(unitId)).locale;
        },
        // Answers before the public gateway gives up on the request (about 100 s), so a long change is
        // reported as still running rather than as a gateway error.
        executeRuntimeAction: (actionId, input, options) => {
          if (localOnly) return Promise.reject(httpError(409, 'This menu action requires a live read.'));
          return this.executeRuntimeBridgeActionForBinding(actionId, input, runtime.runtimeBindingId,
            { ...options, timeoutMs: PLUGIN_CONSOLE_ACTION_WAIT_MS, stillRunningOnTimeout: true });
        },
        actorWid: () => this.operatorConsoleActorWid,
        actorIdentityId: () => this.ensureOperatorConsoleActorIdentityId(),
        audit: (actionId, input, target) => this.auditOperatorConsoleAction(actionId, input, target)
      })
    }).catch((error: unknown) => {
      if (access === 'read' && invocation?.panelState && !unitId &&
          (tool?.target === 'account' || tool?.target === 'profile') && missingExtensionUnit(error)) {
        return { kind: 'console-view.v1', blocks: [{ type: 'text',
          text: 'This panel needs one unit. Choose a Bot Profile serving a single unit, or open the extension from a group.' }] };
      }
      throw error;
    });
  }

  /**
   * A calendar subscription document (.ics) served by any plugin through its one declared resource-token
   * operation; the subscriber's link carries the token. The URL keeps the plugin id, so existing subscriptions
   * (Community Events) keep working; the host names no plugin.
   */
  async pluginCalendarSubscriptionDocument(pluginId: string, params: Record<string, unknown> = {}, query: unknown = {}) {
    const runtime = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(params));
    const loaded = await this.pluginStore.consolePlugin(pluginId, runtime);
    if (!loaded) throw httpError(404, 'The requested plugin is not installed for this console.');
    const tokenOperations = (loaded.source.plugin.manifest.consoleOperations ?? [])
      .filter((operation) => operation.authorization === 'resource-token');
    const operation = tokenOperations.length === 1 ? tokenOperations[0] : undefined;
    if (!operation) throw httpError(404, 'This plugin does not serve a calendar subscription.');
    const { pluginId: _pluginId, ...documentParams } = params;
    return z.object({ filename: z.string(), mimeType: z.string(), body: z.string() }).parse(
      await this.invokeLoadedPluginConsoleOperation(loaded, runtime, operation.operationId, { params: documentParams, query }, 'resource-token'));
  }

  async pluginStagedImage(input: unknown = {}) {
    const parsed = pluginStagedImageParamsSchema.parse(input ?? {});
    const context = await this.resolveRuntimeContext(parsed);
    return stagedPluginInlineImage({ rootDir: this.configForRuntime(context).MEDIA_STORAGE_DIR, pluginId: parsed.pluginId, mediaId: parsed.mediaId });
  }

  /** One collected sticker as the plugin stored it, checked for inline display. */

  /** Onboarding's Members card: status, the one-time late welcome, and resending the welcome to one member. */

  private operatorConsolePublicOrigin(): string {
    return this.deps.publicOrigin ?? WABP_CONSOLE_CANONICAL_ORIGIN;
  }

  /**
   * The inventory loads and verifies every installed plugin and builds a full command router (8-13 s measured on
   * the live host); settings pages ask for it once per command-family control. It is shared per runtime binding
   * until the installed plugin rows change, for at most two minutes.
   */
  async commandInventory(input: unknown = {}): Promise<OperatorConsoleCommandSummary[]> {
    const context = await this.resolveRuntimeContext(selectedRuntimeSchema.parse(input ?? {}));
    const selectedConfig = this.configForRuntime(context);
    const installed = await (this.db.pluginInstallation as Partial<PrismaClient['pluginInstallation']> | undefined)?.findMany?.({
      where: { status: { in: ['INSTALLED', 'REMOVING'] } },
      select: { id: true, pluginId: true, version: true, status: true, checksumSha256: true, trustLevel: true, updatedAt: true },
      orderBy: [{ pluginId: 'asc' }, { id: 'asc' }]
    }) ?? [];
    const key = JSON.stringify([context.runtimeBindingId, pluginLoadPolicyFromConfig(selectedConfig),
      installed.map(row => [row.id, row.pluginId, row.version, row.status, row.checksumSha256, row.trustLevel,
        row.updatedAt instanceof Date ? row.updatedAt.toISOString() : String(row.updatedAt ?? '')])]);
    return this.commandInventoryCache.get(key, () => this.buildCommandInventory(context, selectedConfig));
  }

  private readonly commandInventoryCache = createKeyedResultCache<OperatorConsoleCommandSummary[]>({ ttlMs: 2 * 60_000, maxEntries: 8 });

  private async buildCommandInventory(context: SelectedRuntimeContext, selectedConfig: AppConfig): Promise<OperatorConsoleCommandSummary[]> {
    const loadedPlugins = await this.loadedPluginsForCommandInventory(selectedConfig);
    const router = new CommandRouter(new CommandGuard(this.db, context.whatsAppAccountId, context.runtimeBindingId));
    const i18n = new I18nService({ db: this.db, whatsAppAccountId: context.whatsAppAccountId });
    const pluginManager = new PluginManager(
      this.db,
      loadedPlugins.map((plugin) => plugin.manifest),
      new PrismaAuditLogger(this.db),
      { ...pluginManagerOptionsFromConfig(selectedConfig), runtimeBindingId: context.runtimeBindingId }
    );
    const flowEngine = new FlowEngine({} as TransportAdapter, this.db, undefined, undefined, context.runtimeBindingId);

    registerHelpCommand(router, { db: this.db, whatsAppAccountId: context.whatsAppAccountId, runtimeBindingId: context.runtimeBindingId });
    const archive = this.chatArchiveForRuntime(context);
    const access = this.chatArchiveAccessForRuntime(context);
    registerSubscriptions(router);
    registerChatArchiveCommands(router, {
      archive,
      access,
      exporter: new ChatArchiveExportService(archive, access),
      runtimeConfig: this.runtimeConfigForRuntime(context),
      config: selectedConfig,
      flowEngine,
      audit: new PrismaAuditLogger(this.db)
    });
    for (const plugin of loadedPlugins) {
      await plugin.registerCommands?.(this.pluginCommandContextForInventory({
        plugin,
        router,
        selectedConfig,
        flowEngine,
        i18n,
        loadedPlugins
      }));
    }

    const actionsByCommand = operatorConsoleActionsByCommand();
    const commands = router.listCommands();
    const manifests = new Map(loadedPlugins.map(({ manifest }) => [manifest.pluginId, manifest]));
    // A plugin's stale operation metadata is reported by its runtime; the inventory still lists its commands.
    return commands.map((command) => {
      const commandName = registeredCommandName(command);
      const operatorConsoleActions = actionsByCommand.get(commandName) ?? [];
      return {
        command: commandName,
        operationId: commandOperationId(command, manifests.get(command.metadata.pluginId ?? '')),
        namespace: command.namespace,
        subcommand: command.subcommand,
        pluginId: command.metadata.pluginId,
        plane: command.metadata.plane,
        invocation: command.metadata.invocation,
        conversation: command.metadata.conversation,
        interactionPolicy: effectiveInteractionPolicy(command.metadata),
        interactionPolicyDeclared: Boolean(command.metadata.interactionPolicy),
        mutation: command.metadata.mutation,
        dangerous: command.metadata.dangerous ?? false,
        permission: command.metadata.permission,
        ...(command.metadata.permissionDefault ? { permissionDefault: command.metadata.permissionDefault } : {}),
        requiredAccessPlane: command.metadata.requiredAccessPlane,
        requiredBotCapabilities: command.metadata.requiredBotCapabilities ?? [],
        auditAction: command.metadata.auditAction,
        usage: command.metadata.input?.usage ?? command.metadata.help?.usage,
        ...(command.metadata.input?.schema ? { inputSchema: command.metadata.input.schema } : {}),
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
      const policy = pluginLoadPolicyFromConfig(selectedConfig);
      // Reuse the console's verified loads of immutable artifacts instead of hashing every plugin again.
      const runtime = await new PluginRuntimeLoader({
        db: this.db,
        bundledPlugins: BUNDLED_PLUGIN_SOURCES,
        policy,
        loadInstallationWith: (installation, loader) => loadVerifiedInstallation(installation, loader, policy)
      }).loadPlugins();
      return runtime.plugins;
    } catch {
      return BUNDLED_PLUGINS;
    }
  }

  private pluginCommandContextForInventory(input: {
    plugin: BotPlugin;
    router: CommandRouter;
    selectedConfig: AppConfig;
    flowEngine: FlowEngine;
    i18n: I18nService;
    loadedPlugins: BotPlugin[];
  }): PluginCommandContext {
    const pluginId = input.plugin.manifest.pluginId;
    return {
      router: input.router,
      config: pluginDeploymentConfig(input.selectedConfig, pluginId, input.plugin.manifest),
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
    profileId?: string | undefined;
    unitId?: string | undefined;
    clear: boolean;
    sensitive: boolean;
  }): Promise<void> {
    const actorIdentityId = await this.ensureOperatorConsoleActorIdentityId();
    const unitId = input.profileId
      ? (await this.db.unitProfile.findUnique({ where: { profileId: input.profileId }, select: { unitId: true } }))?.unitId
      : input.unitId;
    await new PrismaAuditLogger(this.db).record({
      actorIdentityId,
      ...(unitId ? { unitId } : {}),
      action: input.auditAction,
      targetJson: {
        controlId: input.controlId,
        plane: input.plane,
        storageKind: input.storageKind,
        runtimeBindingId: input.runtimeBindingId ?? null,
        ...(input.profileId ? { profileId: input.profileId } : {}),
        unitId: unitId ?? null
      },
      metadataJson: {
        source: 'operator-console',
        ...this.operatorConsoleOwner.auditSubject,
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
        ...this.operatorConsoleOwner.auditSubject,
        inputKeys: body && typeof body === 'object' && !Array.isArray(body) ? Object.keys(body) : []
      }
    });
  }

  private async ensureOperatorConsoleActorIdentityId(): Promise<string> {
    const actor = await this.identityAddresses.ensureIdentity(
      this.operatorConsoleActorWid,
      this.operatorConsoleOwner.displayName
    );
    return actor.id;
  }

  private async ensureOperatorConsoleMachineActorIdentityId(): Promise<string> {
    const actor = await this.identityAddresses.ensureIdentity(
      'wabp-console-machine@system', 'Operator console machine'
    );
    return actor.id;
  }

  private async auditOperatorConsoleMachineRequest(actorIdentityId: string, operation: string,
    target: Record<string, unknown>): Promise<void> {
    await new PrismaAuditLogger(this.db).record({
      actorIdentityId,
      action: 'operator_console.machine.requested',
      targetJson: { operation, ...target },
      metadataJson: { source: 'operator-console-machine' }
    });
  }

  private cachedContactTransport(whatsAppAccountId: string): TransportAdapter {
    return {
      getKnownContacts: async () => {
        const contacts = await this.db.whatsAppAccountContact.findMany({
          where: { whatsAppAccountId, active: true },
          select: { wid: true, displayName: true },
          orderBy: { wid: 'asc' }
        });
        return contacts.map((contact) => ({
          wid: contact.wid,
          ...(contact.displayName ? { displayName: contact.displayName } : {})
        }));
      },
      isKnownContact: async (wid: string) => Boolean(
        await this.db.whatsAppAccountContact.findFirst({
          where: { whatsAppAccountId, wid, active: true },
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
        chatProfiles: {
          orderBy: { id: 'asc' },
          include: {
            botProfile: {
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
        ? this.db.whatsAppAccountContact.findMany({
          where: {
            whatsAppAccountId: context.whatsAppAccountId,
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
        const scopes = group?.chatProfiles.map((row) => ({
          id: row.botProfile.id,
          name: row.botProfile.name,
          kind: row.botProfile.kind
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
    };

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

function languageScope(scope?: { kind: LocalePreferenceSubjectKind; subjectId: string } | undefined): LanguagePackSubject {
  return scope ?? { kind: 'GLOBAL', subjectId: 'global' };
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

interface RuntimeBridgeActionOptions {
  signal?: AbortSignal | undefined;
  requireWhatsappReady?: boolean | undefined;
  /** How long to wait for the account; without it most actions wait as long as the request lasts. */
  timeoutMs?: number | undefined;
  /** On timeout, say the action may still finish in the account instead of calling the account unreachable. */
  stillRunningOnTimeout?: boolean | undefined;
}

export const PLUGIN_CONSOLE_ACTION_WAIT_MS = 75_000;
export const PLUGIN_CONSOLE_ACTION_STILL_RUNNING = 'This is still running in the account and may yet finish. '
  + 'Wait a minute, then refresh to see whether it did before trying again: trying again could repeat it.';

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
  return value === 'bot_group' || value === 'bot_contact' ? value : undefined;
}

function knownTypeFromAccessRecords(
  records: Array<{ plane: KnownAccessPlane; sourceKind: KnownAccessSourceKind }>
): KnownTypeFilter | undefined {
  if (records.some((record) =>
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
    case 'bot_group':
      return 2;
    case 'bot_contact':
      return 1;
    default:
      return 0;
  }
}

function parseAccessPlane(value: string | undefined): AccessPlaneFilter | undefined {
  return value === 'group_admin' || value === 'group_member' ? value : undefined;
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
  return 'intentionally_excluded';
}

function constantTimeEqual(left: string, right: string): boolean {
  const leftBuffer = Buffer.from(left);
  const rightBuffer = Buffer.from(right);
  return leftBuffer.length === rightBuffer.length && timingSafeEqual(leftBuffer, rightBuffer);
}

function isMissingFile(error: unknown): boolean {
  return Boolean(error && typeof error === 'object' && 'code' in error && (error as { code?: unknown }).code === 'ENOENT');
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

function operatorConsoleArchiveMediaUrl(mediaId: string, runtimeBindingId: string, perspective?: 'account'): string {
  const query = new URLSearchParams({ runtimeBindingId, disposition: 'inline', ...(perspective ? { perspective } : {}) });
  return `/api/v1/chat/archive/media/${encodeURIComponent(mediaId)}/download?${query.toString()}`;
}

function resolveOperatorConsoleOwner(deps: OperatorConsoleOperationsServiceDeps): OperatorConsoleOwner {
  if (deps.operatorConsoleOwner) return deps.operatorConsoleOwner;
  const topomareUserId = deps.operatorConsoleOwnerUserId
    ?? (process.env.TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID?.trim() || undefined);
  return topomareUserId
    ? topomareOperatorConsoleOwner(z.string().uuid().parse(topomareUserId))
    : LOCAL_OPERATOR_CONSOLE_OWNER;
}

// A direct transcript always belongs to the selected account, even for an old deep link
// or API request that predates the explicit perspective parameter.
export function conversationPerspective(input: { chatId?: string | undefined; perspective?: 'account' | undefined }) {
  return input.chatId && !input.chatId.endsWith('@g.us') ? 'account' as const : input.perspective;
}
