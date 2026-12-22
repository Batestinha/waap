import { z } from 'zod';
import type { UnitClock } from './clock';
import type { PluginDatabaseRegistry } from './database';
import type { ChatArchiveExportDocumentSet, ChatArchiveNativeHistoryCount, PluginChatArchiveExportInput } from './chat-archive';
import { PLUGIN_EXTERNAL_ACTION_ID_PATTERN } from './external-actions';
import type { PluginStoredMedia } from './media-store';

/**
 * Core API 0.3.38: every declared `operator` operation is also reachable on the shared console route
 * `GET|POST /api/v1/plugins/<pluginId>/<unitId>/operations/<name>` (name = operationId without the plugin id).
 * The payload is the query fields, plus the JSON body on POST, with `unitId` from the path and the required
 * `runtimeBindingId` (query or body) kept. GET reaches `read` operations only. Builder endpoints may point there,
 * with ids as query placeholders, for example `.../operations/terminateEvent?eventId=:eventId`.
 */
export const pluginConsoleOperationDeclarationSchema = z.object({
  operationId: z.string().regex(PLUGIN_EXTERNAL_ACTION_ID_PATTERN),
  access: z.enum(['read', 'mutation']),
  authorization: z.enum(['operator', 'resource-token', 'installation-operator']),
  description: z.string().min(1)
}).strict().superRefine((operation, context) => {
  if (operation.authorization === 'resource-token' && operation.access !== 'read') {
    context.addIssue({ code: z.ZodIssueCode.custom, message: 'Resource-token operations must be read-only.' });
  }
});

export type PluginConsoleOperationDeclaration = z.infer<typeof pluginConsoleOperationDeclarationSchema>;

export function validatePluginConsoleOperations(manifest: {
  pluginId: string;
  consoleOperations?: PluginConsoleOperationDeclaration[] | undefined;
}): void {
  const seen = new Set<string>();
  for (const candidate of manifest.consoleOperations ?? []) {
    const operation = pluginConsoleOperationDeclarationSchema.parse(candidate);
    if (!operation.operationId.startsWith(`${manifest.pluginId}.`) || seen.has(operation.operationId)) {
      throw new Error('Console operations must be uniquely declared by their owning plugin.');
    }
    seen.add(operation.operationId);
  }
}

export interface PluginConsoleChoice {
  value: string;
  label: string;
  chatId?: string | undefined;
  timestamp?: string | undefined;
}

export interface PluginConsoleConfigSnapshot {
  id: string;
  configJson: unknown;
  updatedAt: Date;
}

export interface PluginConsoleArchivedGroup {
  chatId: string;
  displayName: string;
  groupId: string;
  profiles: Array<{ id: string; name: string; kind: string }>;
  inheritedFromCommunity: boolean;
  archivedMessageCount: number;
  firstMessageAt: Date | null;
  lastMessageAt: Date | null;
  deliverySummary: {
    messageCount: number;
    messageTypeCounts: Record<string, number>;
    placeholderMessageTypeCounts: Record<string, number>;
  };
}

/** Available only through authenticated operator routes; never through a resource token. */
export interface PluginConsoleArchive {
  status(): Promise<{ ok: boolean; connected?: boolean | undefined; migrated?: boolean | undefined; reason?: string | undefined; message?: string | undefined; missingTables?: string[] | undefined }>;
  groups(unitId: string, since?: Date): Promise<PluginConsoleArchivedGroup[]>;
  group(unitId: string, chatId: string): Promise<{ chatId: string; displayName: string } | undefined>;
  exportChatSet(input: Omit<PluginChatArchiveExportInput, 'actorWid' | 'skipAuthorization'>): Promise<ChatArchiveExportDocumentSet>;
  /** Core API 0.3.72: what a native history share could carry from the archive for a member joining now. */
  countNativeHistory?(unitId: string, chatId: string): Promise<ChatArchiveNativeHistoryCount>;
}

/** Core API 0.3.21: media the plugin staged in its own media store, readable from console operations. */
export interface PluginConsoleMediaStore {
  read(mediaId: string): Promise<PluginStoredMedia | undefined>;
}

/** Server-side capabilities, bound by the host to one account, plugin and invocation. */
export interface PluginConsoleContext {
  profileId?: string | undefined;
  unitId?: string | undefined;
  readonly extension?: import('./console-extensions').ConsoleExtensionContext | undefined;
  /** Legacy name for extension. */
  readonly tool?: import('./console-extensions').ConsoleExtensionContext | undefined;
  targetsForProfile?(profileId: string): Promise<Array<{ chatId: string; name: string; domainId: string; kind: 'community' | 'group' }>>;
  readonly pluginId: string;
  readonly runtimeBindingId: string;
  readonly whatsAppAccountId: string;
  readonly publicOrigin: string;
  readonly dataDirectory: string;
  assertUnit(unitId: string): Promise<void>;
  localeFor(unitId: string): Promise<string>;
  clockFor(unitId: string): Promise<UnitClock>;
  openDatabases(): PluginDatabaseRegistry;
  profiles: {
    lineage(profileId: string): Promise<string[]>;
    descendants(profileId: string): Promise<string[]>;
  };
  archive?: PluginConsoleArchive | undefined;
  /** Core API 0.3.21: read-only access to the plugin's own staged media (for example sticker previews). */
  mediaStore?: PluginConsoleMediaStore | undefined;
  configuration: {
    enabled(profileId: string): Promise<boolean>;
    resolve(profileId: string): Promise<Record<string, unknown>>;
    read(profileId: string): Promise<PluginConsoleConfigSnapshot | null>;
    configure(profileId: string, config: unknown): Promise<void>;
    compareAndSet(profileId: string, expected: Pick<PluginConsoleConfigSnapshot, 'id' | 'updatedAt'>, config: unknown): Promise<{ count: number }>;
  };
  groups: {
    communityForUnit(unitId: string): Promise<PluginConsoleChoice | null>;
    lookup(chatId: string, fallbackLabel: string): Promise<PluginConsoleChoice | null>;
    announcementForCommunity(community: PluginConsoleChoice | null): Promise<PluginConsoleChoice | null>;
    archivedPolls(group: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]>;
    nonAnnouncementChildren(community: PluginConsoleChoice | null, announcement: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]>;
    children(community: PluginConsoleChoice | null): Promise<PluginConsoleChoice[]>;
  };
  executeRuntimeAction(actionId: string, input: unknown, options?: { requireWhatsappReady?: boolean | undefined }): Promise<unknown>;
  actorWid(): string;
  actorIdentityId(): Promise<string>;
  audit(action: string, input: unknown, target?: Record<string, unknown>): Promise<void>;
}

export interface PluginConsoleOperationRegistration {
  operationId: string;
  handler(input: unknown): Promise<unknown> | unknown;
}

/** Operations on an installed package that do not require a bot's runtime or profile. */
export interface PluginInstallationConsoleContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  readonly pluginId: string;
  readonly accountAccess?: import('./account-delivery').AccountAccessConsole;
}

export interface ConsolePlugin {
  registerInstallationConsoleOperations?: ((context: PluginInstallationConsoleContext) => PluginConsoleOperationRegistration[]) | undefined;
  registerConsoleOperations?: ((context: PluginConsoleContext) => PluginConsoleOperationRegistration[]) | undefined;
}

/** Only the host's authorized binding may select a Bot Profile for settings.
 * Operation payloads may have independent resource IDs (e.g. an event template). */
export function requireConsoleProfile(context: Pick<PluginConsoleContext, 'profileId' | 'tool' | 'extension'>): string {
  const id = context.profileId ?? context.extension?.profileId ?? context.tool?.profileId;
  if (!id) throw new Error('This operation requires a bound Bot Profile.');
  return id;
}
