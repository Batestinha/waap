import { directoryAssignments, type DirectoryRead, type DirectorySection } from '../pluginRuntime/communityDirectory';
import { archiveServingUnits } from './archiveServingUnits';
import { federatedAccountWhere, federatedLinkAccountId } from '../identity/federatedSubjectLink';
import { publicMessageText } from './chatArchiveMessagePreview';
import { createHash } from 'node:crypto';
import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { parseCanonicalHttpsIssuer } from '../identity/clientCredentialsTokenProvider';
import { IdentityAddressService } from '../identity/identityAddressService';
import type { ChatArchiveAuthorIdentity, ChatArchiveMediaSummary, ChatArchiveMention, ChatArchiveSearchResult, ChatArchiveService } from './chatArchiveService';
import { MAX_CHAT_ARCHIVE_EXPORT_MESSAGES, MAX_EMBEDDED_AVATAR_DATA_URL_CHARS, normalizedArchiveMediaMimeType, type ChatArchiveExportMessageRange, type ChatArchiveExportService } from './chatArchiveExportService';
import { archivedStickerActionLabel, archivedStickerPackActionLabel, decideArchivedSticker, type ArchivedStickerDecision, type ArchivedStickerHost, type ArchivedStickerMessage } from './archivedStickerSend';
import { chatArchiveBackendRequestSchema, chatArchiveWebRequestSchema, type ChatArchiveBackendAuthorization, type ChatArchiveWebActor, type ChatArchiveWebChat, type ChatArchiveWebJsonResponse, type ChatArchiveWebMessage, type ChatArchiveWebRequest, type ChatArchiveWebSelection } from './chatArchiveWebContracts';
import { logger } from '../logging/logger';
import type { MemberReader } from './archiveMemberReader';
import { isArchiveViewerMessage } from './chatArchiveTranscript';
import { browserArchivePage } from './chatArchiveBrowserPage';
import { archiveMessageKey } from './chatArchiveMessageKey';
import { archiveLiveOverlap } from './chatArchiveLiveWindow';
import { canonicalArchiveQuery, type ArchiveBindingWindow, type CanonicalArchiveFilters, type CanonicalArchiveQuery } from './chatArchiveWebMessageQuery';
import { SensitiveMessageSuppressionService } from './sensitiveMessageSuppression';
import { confinedUnitGroups } from '../governance/access/accessRestrictionService';
import type { ChatReadConfinementSource } from '../governance/access/chatReadConfinements';

const MAX_BINARY_BYTES = 50 * 1024 * 1024;
const MAX_STORED_MEDIA_BYTES = 25 * 1024 * 1024;
const DEFAULT_MEDIA_PAGE_SIZE = 24;
const PREVIEW_CHARACTERS = 1200;
const DETAIL_CHARACTERS = 1_000_000;
interface Window extends ArchiveBindingWindow {
  displayName?: string | null;
  linkedParentChatId?: string | null;
  isHidden?: boolean | null;
  visibilityObservedAt?: Date | null;
}
interface ChatDocuments {
  base: Prisma.WaMessageSearchDocumentWhereInput;
  where: Prisma.WaMessageSearchDocumentWhereInput;
  canonical: CanonicalArchiveQuery | undefined;
  filters: CanonicalArchiveFilters;
}
type WebArchiveReader = Pick<ChatArchiveService, 'getMessageDetail' | 'getMessageDetails' | 'getMediaDownload' | 'avatarDataUrlsForMessages' | 'messagePreviewsById' | 'conversationAvatarDataUrls' | 'visibleTimelineTargetWaMsgIds' | 'latestChatActivity'>;

/** The bindings a set of windows reads from (the serving bot and, after a move, the earlier ones). */
function windowBindings(windows: readonly Window[]): string[] {
  return [...new Set(windows.map(window => window.runtimeBindingId))];
}

/** One chat record per chat: the serving binding's when it has one, else the earlier bot's. */
function preferServingBinding<T extends { chatId: string; runtimeBindingId: string }>(records: T[], serving: string): T[] {
  const byChat = new Map<string, T>();
  for (const record of records) {
    const kept = byChat.get(record.chatId);
    if (!kept || (kept.runtimeBindingId !== serving && record.runtimeBindingId === serving)) byChat.set(record.chatId, record);
  }
  return [...byChat.values()];
}

interface Grants { units: Array<{ id: string; name: string }>; privateAddresses: Map<string, string[]>; identityIds: string[];
  /** Per unit: groups a suspended viewer belonged to when the suspension started (read as exact membership). */
  retainedGroupIds?: Map<string, Set<string>> | undefined }
interface SelectedChat { id: string; chatId: string; runtimeBindingId: string; binding?: { displayName: string | null; account: { displayName: string | null } }; context: string; displayName: string | null; group: { displayName: string; enrollmentStatus: string } | null }
export type ChatArchiveWebResult = { kind: 'json'; body: ChatArchiveWebJsonResponse } | { kind: 'binary'; buffer: Buffer; mimeType: string; filename: string };
export class ChatArchiveWebError extends Error {
  constructor(readonly statusCode: number, readonly publicCode: string, message: string) { super(message); }
}
const notFound = () => new ChatArchiveWebError(404, 'not_found', 'The archive resource is unavailable.');

export class ChatArchiveWebService {
  private readonly issuer: string;
  /** Topomare: the deduplicated allowlist. Native: the runtime's live list of account units (kept by reference). */
  private readonly allowedUnitIds: readonly string[];
  private readonly identityAddresses: IdentityAddressService;
  private readonly sensitiveMessages: SensitiveMessageSuppressionService;
  private archivedStickers?: ArchivedStickerHost;
  /** Installed after plugins register. Absent means the menu simply has no send action. */
  setArchivedStickerHost(host: ArchivedStickerHost): void { this.archivedStickers = host; }
  constructor(private readonly options: {
    db: PrismaClient;
    archive: WebArchiveReader & { forReadBindings?(runtimeBindingIds: readonly string[]): WebArchiveReader };
    exporter: Pick<ChatArchiveExportService, 'exportAuthorizedMessages'>;
    /** The plugin that owns archive units (from the declared chat-archive-access host contract); '' = none. */
    memberReader?: MemberReader;
    communityDirectory?: DirectoryRead | undefined;
    scopePluginId: string;
    externalAccess?: (unitId: string) => Promise<boolean>;
    whatsAppAccountId: string; runtimeBindingId: string; issuer: string; allowedUnitIds: readonly string[];
    /** WABP's own archive site: allowedUnitIds is a live list the runtime refreshes, possibly empty at first. */
    liveUnitIds?: boolean | undefined;
    now?: (() => Date) | undefined;
    currentMemberIdentityIdsForUnit?: ((unitId: string) => Promise<readonly string[]>) | undefined;
    /** Recorded confinements: a confined viewer reaches only the allowed groups of the confined units. */
    confinements?: ChatReadConfinementSource | undefined;
    /** The retired-subgroups provider (host contract): which of these former chats are retired subgroups of their former community. */
    retiredSubgroups?: ((unitId: string, groups: Array<{ chatId: string; parentId: string; formerParentChatId: string | null;
      formerUnitId: string | null; formerRelationOwner: string | null; dismantledAt: string }>) => Promise<Array<{ chatId: string; formerParentId: string }>>) | undefined;
    installationId?: string | undefined;
    allowLegacyV1?: boolean | undefined;
  }) {
    this.issuer = parseCanonicalHttpsIssuer(options.issuer);
    this.allowedUnitIds = options.liveUnitIds ? options.allowedUnitIds : [...new Set(options.allowedUnitIds)];
    this.identityAddresses = new IdentityAddressService(options.db);
    this.sensitiveMessages = new SensitiveMessageSuppressionService(options.db, options.runtimeBindingId || 'unbound');
    if (!options.runtimeBindingId || !options.whatsAppAccountId || (!options.liveUnitIds && !this.allowedUnitIds.length)) throw new Error('Archive requires an explicit account, runtime and workspace unit allowlist.');
  }

  /** Resolve the same linked viewer and visible history windows used by the website. */
  async navigationChats(identityId: string, choices: Array<{ unitId: string; chatIds: string[] }>) {
    const now = this.options.now?.() ?? new Date();
    const requested = choices.filter(choice => this.allowedUnitIds.includes(choice.unitId) && choice.chatIds.some(id => id.endsWith('@g.us')));
    const result: Record<string, Record<string, string>> = {};
    if (!requested.length) return result;
    const actor = await this.options.db.federatedSubjectLink.findFirst({
      where: { issuer: this.issuer, identityId, revokedAt: null, verifiedAt: { lte: now } },
      select: { issuer: true, subject: true, accountId: true, topomareUserId: true }
    });
    if (!actor) return result;
    const viewer = { issuer: actor.issuer, subject: actor.subject, accountId: federatedLinkAccountId(actor) };
    const grants = await this.grants(viewer, now);
    for (const { unitId, chatIds } of requested) {
      if (!grants.units.some(unit => unit.id === unitId)) continue;
      const windows = await this.windows({ unitId }, grants, now);
      const visible = new Set(windows.map(window => window.chatId));
      const ids = chatIds.filter(id => visible.has(id));
      if (!ids.length) continue;
      const chats = preferServingBinding(await this.options.db.waChat.findMany({ where: {
        runtimeBindingId: { in: windowBindings(windows) }, context: 'GROUP', chatId: { in: ids }
      }, select: { chatId: true, id: true, runtimeBindingId: true } }), this.options.runtimeBindingId);
      result[unitId] = Object.fromEntries(chats.map(chat => [chat.chatId, chat.id]));
    }
    return result;
  }

  async read(raw: unknown): Promise<ChatArchiveWebResult> {
    const started = performance.now();
    const trace = { operation: 'invalid', stage: 'contract', status: 200 };
    try {
      const envelope = raw && typeof raw === 'object' && 'schemaVersion' in raw && raw.schemaVersion === 2
        ? chatArchiveBackendRequestSchema.parse(raw) : undefined;
      if (!envelope && !this.options.allowLegacyV1) {
        throw new ChatArchiveWebError(400, 'invalid_request', 'Platform authorization is required.');
      }
      const request = envelope?.request ?? chatArchiveWebRequestSchema.parse(raw);
      trace.operation = request.op;
      return await this.readAuthorized(request, envelope?.authorization, trace);
    } catch (error) {
      trace.status = error instanceof ChatArchiveWebError ? error.statusCode : error instanceof z.ZodError ? 400 : 503;
      throw error;
    } finally {
      logger.info({ ...trace, durationMs: Math.round(performance.now() - started) }, 'Archive backend read completed');
    }
  }

  private async readAuthorized(request: ChatArchiveWebRequest,
    authorization: ChatArchiveBackendAuthorization | undefined, trace: { stage: string }): Promise<ChatArchiveWebResult> {
    const now = this.options.now?.() ?? new Date();
    trace.stage = 'authorization';
    const grants = await this.grants(request.actor, now, authorization);
    if (request.op === 'catalog') return { kind: 'json', body: { schemaVersion: 1, units: grants.units, personal: { available: grants.privateAddresses.size > 0 && grants.units.length > 0 } } };
    trace.stage = 'archive';
    const authorized = await this.windows(request.selection, grants, now);
    if (request.op === 'chats') return { kind: 'json', body: await this.chats(request, authorized, now, authorization) };
    if (request.op === 'avatars') return { kind: 'json', body: await this.avatars(request, authorized, now, authorization) };
    const personal = 'personal' in request.selection;
    const chat = await this.options.db.waChat.findFirst({ where: { id: request.chatId, runtimeBindingId: { in: windowBindings(authorized) },
      ...(personal ? { context: 'PRIVATE', OR: this.chatKeys(authorized) } : {}) },
      select: { id: true, chatId: true, runtimeBindingId: true, context: true, displayName: true,
        binding: { select: { displayName: true, account: { select: { displayName: true } } } },
        group: { select: { displayName: true, enrollmentStatus: true } } } });
    if (!chat || !authorized.some(window => window.chatId === chat.chatId) || personal !== (chat.context === 'PRIVATE')) throw notFound();
    const windows = personal ? authorized.filter(window => window.chatId === chat.chatId && window.runtimeBindingId === chat.runtimeBindingId) : authorized;
    if (!windows.length) throw notFound();
    const chatWindows = windows.filter(window => window.chatId === chat.chatId);
    const base = await this.predicate(chatWindows, now);
    const where: Prisma.WaMessageSearchDocumentWhereInput = { AND: [base, { chatId: chat.chatId }, ...filterPredicates(request)] };
    const canonical = personal ? undefined : canonicalArchiveQuery(this.options.db, chatWindows, this.options.runtimeBindingId, now);
    const filters = archiveFilters(request);
    const documents: ChatDocuments = { base, where, canonical, filters };
    if (request.op === 'locate-page') {
      const snapshot = request.snapshot ? new Date(request.snapshot) : now;
      if (snapshot > now) throw new ChatArchiveWebError(400, 'invalid_snapshot', 'Invalid page snapshot.');
      const order = request.order ?? 'desc';
      const size = request.pageSize ?? (request.section === 'media' ? DEFAULT_MEDIA_PAGE_SIZE : 50);
      const selectedWhere: Prisma.WaMessageSearchDocumentWhereInput = {
        AND: [where, { firstArchivedAt: { lte: snapshot } },
          ...(request.section === 'media' ? [{ message: { is: { hasMedia: true } } }] : [])]
      };
      const pageFilters = { ...filters, snapshot, mediaOnly: request.section === 'media' };
      const total = canonical ? await canonical.count(pageFilters)
        : await this.options.db.waMessageSearchDocument.count({ where: selectedWhere });
      const pageCount = Math.max(1, Math.ceil(total / size));
      const page = Math.min(request.page, pageCount);
      const offset = (page - 1) * size;
      const [boundary] = !offset ? [] : canonical ? await canonical.page(pageFilters, order, 1, { offset: offset - 1 })
        : await this.options.db.waMessageSearchDocument.findMany({
        where: selectedWhere,
        select: { id: true, paginationTimestamp: true },
        orderBy: [{ paginationTimestamp: order }, { id: order }],
        skip: offset - 1,
        take: 1
      });
      const viewRequest = chatArchiveWebRequestSchema.parse({
        schemaVersion: 1,
        actor: request.actor,
        op: request.section === 'media' ? 'media-view' : 'view',
        selection: request.selection,
        chatId: request.chatId,
        pageSize: size,
        order,
        ...(request.query ? { query: request.query } : {}),
        ...(request.since ? { since: request.since } : {}),
        ...(request.until ? { until: request.until } : {})
      });
      await this.assertStillAuthorized(request, windows, authorization);
      return { kind: 'json', body: {
        schemaVersion: 1,
        page,
        pageCount,
        snapshot: snapshot.toISOString(),
        cursor: boundary
          ? encodePageCursor(viewRequest, boundary.id, boundary.paginationTimestamp.toISOString(), snapshot)
          : null
      } };
    }
    if (request.op === 'locate-message') {
      const selectedWhere = { AND: [where, { firstArchivedAt: { lte: now } }] };
      const pageFilters = { ...filters, snapshot: now };
      const target = canonical ? await canonical.document(request.messageId, pageFilters)
        : await this.options.db.waMessageSearchDocument.findFirst({
        where: { AND: [selectedWhere, { id: request.messageId }] }, select: { id: true, paginationTimestamp: true }
      });
      if (!target) throw notFound();
      const order = request.order ?? 'desc';
      const ahead = order === 'desc' ? 'gt' : 'lt';
      const rank = canonical ? await canonical.count({ ...pageFilters,
        seek: { at: target.paginationTimestamp, id: target.id, direction: ahead } })
        : await this.options.db.waMessageSearchDocument.count({ where: { AND: [selectedWhere,
        { OR: [{ paginationTimestamp: { [ahead]: target.paginationTimestamp } },
          { paginationTimestamp: target.paginationTimestamp, id: { [ahead]: target.id } }] }] } });
      const size = request.pageSize ?? 50;
      const offset = Math.floor(rank / size) * size;
      const [boundary] = !offset ? [] : canonical ? await canonical.page(pageFilters, order, 1, { offset: offset - 1 })
        : await this.options.db.waMessageSearchDocument.findMany({ where: selectedWhere,
        select: { id: true, paginationTimestamp: true }, orderBy: [{ paginationTimestamp: order }, { id: order }],
        skip: offset - 1, take: 1 });
      const viewRequest = chatArchiveWebRequestSchema.parse({ schemaVersion: 1, actor: request.actor,
        op: 'view', selection: request.selection, chatId: request.chatId, pageSize: size, order });
      await this.assertStillAuthorized(request, windows, authorization);
      return { kind: 'json', body: { schemaVersion: 1, messageId: target.id, page: Math.floor(rank / size) + 1,
        snapshot: now.toISOString(), cursor: boundary
          ? encodePageCursor(viewRequest, boundary.id, boundary.paginationTimestamp.toISOString(), now) : null } };
    }
    if (request.op === 'messages' || request.op === 'view') {
      const selected = request.op === 'view' && request.includeTimelineEvents
        ? await this.withTimelineEventTargets(documents, request, chatWindows)
        : documents;
      return { kind: 'json', body: await this.messages(request, chat, windows, selected, now, grants.identityIds, authorization) };
    }
    if (request.op === 'media-view') return { kind: 'json', body: await this.mediaView(request, chat, windows, documents, now, grants.identityIds, authorization) };
    if (request.op === 'message' || request.op === 'send-sticker' || request.op === 'send-sticker-pack') {
      const messageId = canonical ? (await canonical.document(request.messageId, filters))?.id : request.messageId;
      if (!messageId) throw notFound();
      const row = await this.options.db.waMessageSearchDocument.findFirst({
        where: { AND: [where, { id: messageId }] },
        select: {
          id: true, runtimeBindingId: true, timestamp: true, fromMe: true, messageType: true, bodyText: true,
          message: { select: {
            waMsgId: true, payloadJson: true,
            media: { select: { id: true, filename: true, mimeType: true, sha256: true, storageKey: true, expiresAt: true, redactedAt: true, sizeBytes: true } }
          } }
        }
      });
      if (!row) throw notFound();
      if ((request.op === 'send-sticker' && row.messageType !== 'sticker')
        || (request.op === 'send-sticker-pack' && row.messageType !== 'sticker_pack')) {
        return { kind: 'json', body: { schemaVersion: 1, result: 'refused' } };
      }
      // Stickers and packs only need type, hash, and retained bytes. The full
      // detail loads replies, reactions, and object-state rows the menu never shows.
      if ((row.messageType === 'sticker' || row.messageType === 'sticker_pack') && row.message) {
        this.detailCutoff(row, chat, windows, now);
        if (request.op !== 'message') await this.assertStillAuthorized(request, windows, authorization);
        const decision = await this.stickerDecision(request, chat.chatId, grants, {
          messageType: row.messageType, waMsgId: row.message.waMsgId, payloadJson: row.message.payloadJson,
          media: row.message.media.filter((media) => !media.redactedAt).map((media) => ({
            id: media.id, filename: media.filename, mimeType: media.mimeType, sha256: media.sha256,
            hasBinary: Boolean(media.storageKey), expiresAt: media.expiresAt
          }))
        }, now, row.runtimeBindingId);
        if (request.op === 'send-sticker' || request.op === 'send-sticker-pack') return this.stickerSendResult(request.op, decision);
        return { kind: 'json', body: { schemaVersion: 1, message: this.actionProjection(row, chat.id, now), ...this.stickerActions(decision, request.locale) } };
      }
      if (request.op !== 'message') return { kind: 'json', body: { schemaVersion: 1, result: 'refused' } };
      const [message] = await this.details([row], chat, windows, documents, now);
      if (!message) throw notFound();
      const decision = await this.stickerDecision(request, chat.chatId, grants, message, now);
      await this.assertStillAuthorized(request, windows, authorization);
      return { kind: 'json', body: { schemaVersion: 1, message: this.project(message, chat.id, DETAIL_CHARACTERS, now, new Set(grants.identityIds), personal), ...this.stickerActions(decision, request.locale) } };
    }
    if (request.op === 'media') {
      const row = await this.options.db.waMessageMedia.findFirst({ where: { id: request.mediaId, runtimeBindingId: { in: windowBindings(windows) }, redactedAt: null, OR: [{ expiresAt: null }, { expiresAt: { gt: now } }], message: { is: { searchDocument: { is: where } } } }, select: { id: true, sizeBytes: true } });
      if (!row) throw notFound();
      if (row.sizeBytes && row.sizeBytes > MAX_BINARY_BYTES) throw new ChatArchiveWebError(413, 'media_too_large', 'This file is too large for a browser download.');
      const media = await this.archiveFor(windows).getMediaDownload(row.id, now, windowBindings(windows));
      if (!media || media.chatId !== chat.chatId) throw notFound();
      if (media.buffer.length > MAX_BINARY_BYTES) throw new ChatArchiveWebError(413, 'media_too_large', 'This file is too large for a browser download.');
      await this.assertStillAuthorized(request, windows, authorization);
      return { kind: 'binary', buffer: media.buffer, mimeType: normalizedArchiveMediaMimeType(media.media.mimeType), filename: media.media.filename || 'archive-file' };
    }
    const count = canonical ? await canonical.count(filters) : await this.options.db.waMessageSearchDocument.count({ where });
    const candidates = canonical ? await canonical.page(filters, 'desc', MAX_CHAT_ARCHIVE_EXPORT_MESSAGES + 1, { timestamp: true })
      : await this.options.db.waMessageSearchDocument.findMany({ where,
      select: { id: true, timestamp: true }, orderBy: [{ timestamp: 'desc' }, { id: 'desc' }],
      take: MAX_CHAT_ARCHIVE_EXPORT_MESSAGES + 1 });
    const omittedBoundary = candidates[MAX_CHAT_ARCHIVE_EXPORT_MESSAGES];
    const rows = candidates.slice(0, MAX_CHAT_ARCHIVE_EXPORT_MESSAGES).reverse();
    const [oldest] = !omittedBoundary ? [] : canonical ? await canonical.page(filters, 'asc', 1, { timestamp: true })
      : await this.options.db.waMessageSearchDocument.findMany({ where,
        select: { id: true, timestamp: true }, orderBy: [{ timestamp: 'asc' }, { id: 'asc' }], take: 1 });
    const details: ChatArchiveSearchResult[] = [];
    // Bound each projection and resolve shared author/event data once per batch.
    for (let offset = 0; offset < rows.length; offset += 100) {
      details.push(...await this.details(rows.slice(offset, offset + 100), chat, windows, documents, now, request.until));
    }
    const avatarDataUrls = await this.archiveFor(windows).avatarDataUrlsForMessages([...details].reverse(), {
      maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS,
      prioritizeMessageOrder: true
    });
    const omittedRange: ChatArchiveExportMessageRange | null = oldest && omittedBoundary
      ? { firstMessageAt: oldest.timestamp, lastMessageAt: omittedBoundary.timestamp }
      : null;
    const document = await this.options.exporter.exportAuthorizedMessages({ chatId: chat.id,
      chatTitle: chatMetadata(chat, windows).title, format: request.format, locale: request.locale,
      messages: details.map(detail => sanitizedExportMessage(detail, chat.id, now)), avatarDataUrls,
      viewerIdentityIds: grants.identityIds,
      privateViewerPerspective: chat.context === 'PRIVATE',
      totalMessageCount: count, omittedRange, overflowStrategy: 'truncate_oldest', maxBytes: MAX_BINARY_BYTES });
    await this.assertStillAuthorized(request, windows, authorization);
    return { kind: 'binary', buffer: document.buffer, mimeType: document.mimeType, filename: document.filename };
  }

  private async grants(actor: ChatArchiveWebActor, now: Date,
    authorization?: ChatArchiveBackendAuthorization): Promise<Grants> {
    const granted = await this.membershipGrants(actor, now, authorization);
    const enabled = async (unitId: string) => await this.options.externalAccess?.(unitId) === true;
    const grants = { ...granted, units: (await Promise.all(granted.units.map(async unit => await enabled(unit.id) ? unit : undefined)))
      .filter(unit => unit !== undefined) };
    if (!this.options.confinements || !grants.identityIds.length) return grants;
    const confinements = await this.options.confinements.confinementsFor(grants.identityIds);
    if (!confinements.length) return grants;
    const confined = confinedUnitGroups(confinements);
    const expelled = new Set([...confined].filter(([, groups]) => groups.size === 0).map(([unitId]) => unitId));
    const retained = new Map([...confined].filter(([, groups]) => groups.size > 0));
    let units = grants.units.filter(unit => !expelled.has(unit.id));
    if (!authorization) {
      // Platform-authorized reads already list confined viewers; local legacy reads add them here.
      const known = new Set(units.map(unit => unit.id));
      const missing = [...retained.keys()].filter(unitId => !known.has(unitId) && !expelled.has(unitId)
        && this.allowedUnitIds.includes(unitId));
      const visible = (await Promise.all(missing.map(async id => await enabled(id) ? id : undefined))).filter(id => id !== undefined);
      if (visible.length) {
        units = [...units, ...await archiveServingUnits(this.options.db, { accountId: this.options.whatsAppAccountId,
          bindingId: this.options.runtimeBindingId, unitIds: visible, pluginId: this.options.scopePluginId })].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id));
      }
    }
    return { ...grants, units, privateAddresses: units.length ? grants.privateAddresses : new Map(), retainedGroupIds: retained };
  }

  private async membershipGrants(actor: ChatArchiveWebActor, now: Date,
    authorization?: ChatArchiveBackendAuthorization): Promise<Grants> {
    if (authorization && (authorization.installationId !== this.options.installationId
      || new Date(authorization.expiresAt).getTime() < now.getTime())) {
      throw new ChatArchiveWebError(503, 'authorization_unavailable', 'Archive membership evidence is unavailable.');
    }
    if (actor.issuer !== this.issuer) return { units: [], privateAddresses: new Map(), identityIds: [] };
    const links = await this.options.db.federatedSubjectLink.findMany({ where: { issuer: actor.issuer, subject: actor.subject,
      ...federatedAccountWhere((actor.accountId ?? actor.topomareUserId)!), revokedAt: null, verifiedAt: { lte: now },
      ...(authorization ? { identityId: { in: authorization.identityIds } } : {}) }, select: { identityId: true } });
    // Platform may authorize a short-lived machine browser to an exact unit
    // without claiming that the machine owns a WhatsApp identity. Human
    // authorizations still require every centrally asserted identity to have a
    // live local link so that revocation remains effective.
    if (!links.length && (!authorization || authorization.identityIds.length > 0)) {
      return { units: [], privateAddresses: new Map(), identityIds: [] };
    }
    const identityIds = [...new Set(links.map(link => link.identityId))];
    const units = await archiveServingUnits(this.options.db, { accountId: this.options.whatsAppAccountId, bindingId: this.options.runtimeBindingId,
      pluginId: this.options.scopePluginId, unitIds: authorization ? this.allowedUnitIds.filter(id => authorization.unitIds.includes(id)) : this.allowedUnitIds,
      ...(!authorization ? { identityIds } : {}) });
    const privateAddresses = new Map((await Promise.all(identityIds.map(async id => [id, await this.identityAddresses.privateArchiveChatIds(id)] as const)))
      .filter(([, addresses]) => addresses.length));
    if (authorization || !this.options.currentMemberIdentityIdsForUnit) return { units, privateAddresses, identityIds };
    const identities = new Set(identityIds);
    const current = await Promise.all(units.map(async unit => ({ unit, members: await this.options.currentMemberIdentityIdsForUnit!(unit.id) })));
    return { units: current.filter(item => item.members.some(id => identities.has(id))).map(item => item.unit), privateAddresses, identityIds };
  }

  /** The archive reader for these windows' bindings (the serving bot and, after a move, the earlier ones). */
  private archiveFor(windows: readonly Window[]): WebArchiveReader {
    return this.options.archive.forReadBindings?.(windowBindings(windows)) ?? this.options.archive;
  }

  private async windows(selection: ChatArchiveWebSelection, grants: Grants, now: Date): Promise<Window[]> {
    if (!grants.units.length) throw notFound();
    if ('personal' in selection) {
      if (!grants.privateAddresses.size) throw notFound();
      return this.personalWindows(grants);
    }
    if (!grants.units.some(unit => unit.id === selection.unitId)) throw notFound();
    const windows = await this.options.db.waChatArchiveUnitLink.findMany({
      // Every binding the unit was ever linked through (the unit is authorized above); each link
      // only opens its own binding's history within its own validity window.
      where: { unitId: selection.unitId },
      select: { chatId: true, runtimeBindingId: true, displayName: true, linkedParentChatId: true, isHidden: true, visibilityObservedAt: true, validFrom: true, validUntil: true },
      orderBy: { id: 'asc' }
    });
    // A window never reads without a binding: an unset filter would match every binding.
    for (const window of windows) window.runtimeBindingId ??= this.options.runtimeBindingId;
    const readable = await this.options.memberReader?.(grants.identityIds, selection.unitId);
    if (!readable?.size) return [];
    const retained = grants.retainedGroupIds?.get(selection.unitId);
    if (retained) {
      const groups = await this.options.db.groupRegistry.findMany({
        where: { runtimeBindingId: this.options.runtimeBindingId, id: { in: [...retained] } }, select: { id: true, chatId: true }
      });
      const confined = new Set(groups.filter(group => retained.has(group.id)).map(group => group.chatId));
      return windows.filter(window => readable.has(window.chatId) && confined.has(window.chatId));
    }
    return windows.filter(window => readable.has(window.chatId));
  }

  private async personalWindows(grants: Grants): Promise<Window[]> {
    const ownBinding = this.options.runtimeBindingId;
    const privateWindows = new Map<string, Window>();
    const add = (identityId: string, runtimeBindingId: string) => {
      for (const chatId of grants.privateAddresses.get(identityId) ?? []) {
        privateWindows.set(`${runtimeBindingId}:${chatId}`, { chatId, runtimeBindingId, validFrom: null, validUntil: null });
      }
    };
    for (const identityId of grants.privateAddresses.keys()) add(identityId, ownBinding);
    const unitIds = grants.units.filter(unit => !grants.retainedGroupIds?.has(unit.id)).map(unit => unit.id);
    if (!unitIds.length) return [...privateWindows.values()];

    // A bot shares a setting with this identity when it uses a profile in a group
    // they both belong to in an authorized unit. The identity and bot must agree
    // on the same recorded membership before its private aliases can be used there.
    const chatIds = (await this.options.db.unitChat.findMany({ where: { unitId: { in: unitIds } }, select: { chatId: true } }))
      .map(chat => chat.chatId);
    if (!chatIds.length) return [...privateWindows.values()];
    const memberships = await this.options.db.identityAccessRecord.findMany({
      where: {
        identityId: { in: [...grants.privateAddresses.keys()] }, runtimeBindingId: { not: ownBinding }, active: true,
        sourceKind: { in: ['MANAGED_GROUP_ADMIN', 'MANAGED_GROUP_MEMBER'] },
        group: { is: { chatId: { in: chatIds }, enrollmentStatus: 'ENROLLED', standsAside: false, chatProfiles: { some: {} } } }
      },
      select: { identityId: true, runtimeBindingId: true, group: { select: { runtimeBindingId: true } } },
      distinct: ['identityId', 'runtimeBindingId', 'groupId']
    });
    for (const membership of memberships) {
      if (membership.group?.runtimeBindingId === membership.runtimeBindingId) add(membership.identityId, membership.runtimeBindingId);
    }
    return [...privateWindows.values()];
  }

  private chatKeys(windows: Window[]) {
    return windows.map(({ chatId, runtimeBindingId }) => ({ chatId, runtimeBindingId }));
  }

  private async predicate(windows: Window[], now: Date): Promise<Prisma.WaMessageSearchDocumentWhereInput> {
    const build = await this.archivePredicateBuilder(windows, now);
    return build(windows);
  }

  /** Resolve sensitive messages once per binding, then build each query from its own authorized windows. */
  /** Former parents of retired chats, as the retired-subgroups provider confirms them. Nothing when there is none, or it fails. */
  private async retiredSubgroups(unitId: string, chatIds: string[]): Promise<Map<string, string>> {
    const ask = this.options.retiredSubgroups;
    if (!ask || !chatIds.length) return new Map();
    const facts = await this.options.db.dismantledChat.findMany({ where: { chatId: { in: [...new Set(chatIds)] } },
      select: { chatId: true, formerParentChatId: true, formerUnitId: true, formerRelationOwner: true, dismantledAt: true } });
    const unitIds = [...new Set(facts.flatMap(fact => fact.formerUnitId ?? []))];
    const roots = new Map((unitIds.length ? await this.options.db.unit.findMany({ where: { id: { in: unitIds }, kind: 'COMMUNITY' },
      select: { id: true, rootChatId: true } }) : []).map(unit => [unit.id, unit.rootChatId]));
    const groups = facts.flatMap(fact => {
      const parentId = fact.formerParentChatId ?? roots.get(fact.formerUnitId ?? '');
      return parentId && parentId !== fact.chatId ? [{ ...fact, parentId, dismantledAt: fact.dismantledAt.toISOString() }] : [];
    });
    const confirmed = new Map<string, string>();
    for (let start = 0; start < groups.length; start += 200) {
      const batch = groups.slice(start, start + 200);
      const asked = new Map(batch.map(group => [group.chatId, group.parentId]));
      const answer = await ask(unitId, batch).catch(() => []);
      for (const relation of Array.isArray(answer) ? answer : []) {
        if (asked.get(relation.chatId) === relation.formerParentId) confirmed.set(relation.chatId, relation.formerParentId);
      }
    }
    return confirmed;
  }

  private async archivePredicateBuilder(windows: Window[], now: Date) {
    const excludedByBinding = new Map(await Promise.all(windowBindings(windows).map(async runtimeBindingId => {
      const suppression = runtimeBindingId === this.options.runtimeBindingId ? this.sensitiveMessages
        : new SensitiveMessageSuppressionService(this.options.db, runtimeBindingId);
      return [runtimeBindingId, await suppression.archiveExclusion()] as const;
    })));
    return (selected: Window[]): Prisma.WaMessageSearchDocumentWhereInput => {
      const branches = windowBindings(selected).map(runtimeBindingId => {
        const exclusion = excludedByBinding.get(runtimeBindingId);
        if (!exclusion) throw notFound();
        return {
          runtimeBindingId,
          OR: selected.filter(window => window.runtimeBindingId === runtimeBindingId).map(window => ({
            chatId: window.chatId,
            timestamp: { ...(window.validFrom ? { gte: window.validFrom } : {}), ...(window.validUntil ? { lt: window.validUntil } : {}) }
          })),
          message: { is: { archiveDisposition: { notIn: ['technical_hidden', 'unsupported_diagnostic'] }, ...exclusion } }
        };
      });
      return { redactedAt: null, AND: [{ OR: [{ expiresAt: null }, { expiresAt: { gt: now } }] }, { OR: branches }] };
    };
  }

  private async avatars(request: Extract<ChatArchiveWebRequest, { op: 'avatars' }>, windows: Window[], now: Date,
    authorization?: ChatArchiveBackendAuthorization) {
    if ('personal' in request.selection) return { schemaVersion: 1 as const, avatars: [] };
    const byChat = new Map(windows.filter(window => !window.validUntil || window.validUntil > now)
      .map(window => [window.chatId, window.linkedParentChatId]));
    const rows = await this.options.db.waChat.findMany({
      where: { id: { in: request.chatIds }, context: 'GROUP', chatId: { in: [...byChat.keys()] },
        runtimeBindingId: { in: windowBindings(windows) } },
      select: { id: true, chatId: true, group: { select: { communityMetadata: { select: { linkedParentChatId: true } } } } }
    });
    const parent = (row: typeof rows[number]) => row.group?.communityMetadata?.linkedParentChatId ?? byChat.get(row.chatId);
    const ids = [...new Set(rows.flatMap(row => {
      const parentId = parent(row);
      return parentId ? [row.chatId, parentId] : [row.chatId];
    }))];
    const photos = await this.archiveFor(windows).conversationAvatarDataUrls(ids);
    await this.assertStillAuthorized(request, windows, authorization);
    return { schemaVersion: 1 as const, avatars: rows.map(row => {
      const avatarDataUrl = photos.get(row.chatId);
      const communityAvatarDataUrl = photos.get(parent(row) ?? '');
      return { id: row.id, ...(avatarDataUrl ? { avatarDataUrl } : {}),
        ...(communityAvatarDataUrl ? { communityAvatarDataUrl } : {}) };
    }) };
  }

  private async chats(request: Extract<ChatArchiveWebRequest, { op: 'chats' }>, windows: Window[], now: Date, authorization?: ChatArchiveBackendAuthorization) {
    const personal = 'personal' in request.selection;
    const rows = await this.options.db.waChat.findMany({
      where: { context: personal ? 'PRIVATE' : 'GROUP', ...(personal ? { OR: this.chatKeys(windows) }
        : { runtimeBindingId: { in: windowBindings(windows) }, chatId: { in: [...new Set(windows.map(window => window.chatId))] } }) },
      select: { id: true, chatId: true, runtimeBindingId: true, context: true, displayName: true,
        binding: { select: { displayName: true, account: { select: { displayName: true } } } },
        group: { select: { displayName: true, enrollmentStatus: true, communityMetadata: { select: { linkedParentChatId: true, isCommunity: true } } } } }
    });
    const records = personal ? rows : preferServingBinding(rows, this.options.runtimeBindingId);
    const predicateFor = ({ chatId, runtimeBindingId }: { chatId: string; runtimeBindingId?: string }) =>
      personal ? { chatId, runtimeBindingId: runtimeBindingId! } : { chatId };
    const keyOf = ({ chatId, runtimeBindingId }: { chatId: string; runtimeBindingId?: string }) =>
      personal ? `${runtimeBindingId}:${chatId}` : chatId;
    const candidates = records.filter(chat => !request.chatId || chat.id === request.chatId).map(chat => ({ chat, ...chatMetadata(chat, windows) })).filter(item => !request.status || request.status === 'all' || item.retired === (request.status === 'retired'));
    const windowsByChat = new Map(candidates.map(({ chat }) => [keyOf(chat), [] as Window[]]));
    for (const window of windows) windowsByChat.get(keyOf(window))?.push(window);
    const candidateWindows = [...windowsByChat.values()].flat();
    const buildPredicate = await this.archivePredicateBuilder(candidateWindows, now);
    // Only communities referenced by already-authorized chats contribute labels.
    // Structural IDs cannot be used as archive chat IDs or authorize siblings.
    // A retired chat that left a community nests under it only where the plugin providing retired subgroups (Community
    // Governor) says it is one of them (USER 12-14: governance behaviour, not the archive's own). Labels only: the windows
    // above decide what is read.
    const retiredSubgroups = !personal && 'unitId' in request.selection
      ? await this.retiredSubgroups(request.selection.unitId, candidates.filter(item => item.retired).map(item => item.chat.chatId))
      : new Map<string, string>();
    const parentFor = (chat: typeof records[number]) => chat.group?.communityMetadata?.isCommunity
      ? chat.chatId : chat.group?.communityMetadata?.linkedParentChatId
        ?? retiredSubgroups.get(chat.chatId)
        ?? windows.find(window => window.chatId === chat.chatId)?.linkedParentChatId;
    const parentIds = [...new Set(candidates.map(({ chat }) => parentFor(chat)).filter((id): id is string => Boolean(id)))];
    const parents = parentIds.length ? await this.options.db.groupRegistry.findMany({
      where: { runtimeBindingId: this.options.runtimeBindingId, chatId: { in: parentIds } },
      select: { chatId: true, displayName: true }
    }) : [];
    const parentNames = new Map(parents.map(parent => [parent.chatId, parent.displayName]));
    const titleMatches = request.query ? candidates.filter(item => item.title.toLocaleLowerCase().includes(request.query!.toLocaleLowerCase()))
      .map(item => predicateFor(item.chat)) : [];
    const dateFilters = filterPredicates({ since: request.since, until: request.until });
    const where: Prisma.WaMessageSearchDocumentWhereInput = {
      AND: [buildPredicate(candidateWindows), ...dateFilters,
        ...(request.query ? [{ OR: [{ searchText: { contains: request.query, mode: 'insensitive' as const } }, ...titleMatches] }] : [])]
    };
    const canonical = personal ? undefined : canonicalArchiveQuery(this.options.db, candidateWindows, this.options.runtimeBindingId, now);
    const grouped = canonical ? await canonical.groups({ ...archiveFilters(request), titleMatches: titleMatches.map(match => match.chatId) })
      : await this.options.db.waMessageSearchDocument.groupBy({ by: personal ? ['chatId', 'runtimeBindingId'] : ['chatId'],
        where, _count: { _all: true }, _min: { timestamp: true }, _max: { timestamp: true } });
    const byChat = new Map(grouped.map(group => [keyOf(group), group]));
    const sections = new Map<string, DirectorySection>();
    if ('unitId' in request.selection && this.options.communityDirectory) {
      for (const parent of parentIds) {
        const ids = candidates.filter(({ chat, retired }) => !retired && parentFor(chat) === parent && byChat.has(keyOf(chat)))
          .map(({ chat }) => chat.chatId);
        const assignments = await directoryAssignments(this.options.communityDirectory, request.selection.unitId, parent, ids);
        for (const [id, section] of assignments) sections.set(id, section);
      }
    }
    const items: ChatArchiveWebChat[] = candidates.flatMap(({ chat, title, retired }): ChatArchiveWebChat[] => {
      const group = byChat.get(keyOf(chat));
      const parent = parentFor(chat);
      const community = parent ? { id: `community_${createHash('sha256').update(this.options.runtimeBindingId + ':' + parent).digest('hex').slice(0, 32)}`,
        title: parentNames.get(parent) || 'Community' } : undefined;
      return group ? [{ ...(community ? { community } : {}), ...(sections.has(chat.chatId) ? { section: sections.get(chat.chatId)! } : {}), id: chat.id, title, kind: chat.context === 'GROUP' ? 'group' : 'personal', retired, messageCount: group._count._all, firstMessageAt: group._min.timestamp?.toISOString() ?? null, lastMessageAt: group._max.timestamp?.toISOString() ?? null }] : [];
    });
    items.sort((left, right) => (right.lastMessageAt ?? '').localeCompare(left.lastMessageAt ?? '') || right.id.localeCompare(left.id));
    const cursor = decodeCursor(request);
    const remaining = cursor ? items.filter(item => (item.lastMessageAt ?? '') < cursor.t || ((item.lastMessageAt ?? '') === cursor.t && item.id < cursor.id)) : items;
    const page = remaining.slice(0, request.pageSize ?? 50);
    // Keep every preview query limited to that chat's authorization windows.
    const recordById = new Map(records.map(record => [record.id, record]));
    const previewIds = new Map<string, string>();
    for (let offset = 0; offset < page.length; offset += 8) {
      await Promise.all(page.slice(offset, offset + 8).map(async item => {
        const record = recordById.get(item.id)!;
        const selected = windowsByChat.get(keyOf(record)) ?? [];
        const copies = personal ? undefined : canonicalArchiveQuery(this.options.db, selected, this.options.runtimeBindingId, now);
        const row = copies ? (await copies.page({ since: request.since, until: request.until }, 'desc', 1, { timestamp: true }))[0]
          : await this.options.db.waMessageSearchDocument.findFirst({
            where: { AND: [buildPredicate(selected), ...dateFilters, predicateFor(record)] },
            orderBy: [{ timestamp: 'desc' }, { id: 'desc' }], select: { id: true }
          });
        if (row) previewIds.set(item.id, row.id);
      }));
    }
    const previews = await this.archiveFor(windows).messagePreviewsById({ searchDocumentIds: [...previewIds.values()], now });
    const previewsById = new Map(previews.map(preview => [preview.searchDocumentId, preview]));
    const avatarIds = personal ? [] : [...new Set(page.flatMap(item => {
      const record = recordById.get(item.id)!;
      return [record.chatId, parentFor(record) ?? ''].filter(Boolean);
    }))];
    const avatars = await this.archiveFor(windows).conversationAvatarDataUrls(avatarIds, true);
    const enriched = page.map(item => {
      const preview = previewsById.get(previewIds.get(item.id) ?? '');
      const record = recordById.get(item.id)!;
      const avatarDataUrl = avatars.get(record.chatId);
      const parentAvatar = avatars.get(parentFor(record) ?? '');
      const enriched = { ...item, ...(avatarDataUrl ? { avatarDataUrl } : {}),
        ...(item.community && parentAvatar ? { community: { ...item.community, avatarDataUrl: parentAvatar } } : {}) };
      if (!preview) return enriched;
      const { searchDocumentId: _id, chatId: _chatId, ...lastMessage } = preview;
      return { ...enriched, lastMessage };
    });
    await this.assertStillAuthorized(request, windows, authorization);
    return { schemaVersion: 1 as const, items: enriched, pageInfo: pageInfo(request, page.at(-1)?.id, page.at(-1)?.lastMessageAt ?? undefined, remaining.length > page.length) };
  }

  private async messages(request: Extract<ChatArchiveWebRequest, { op: 'messages' | 'view' }>, chat: SelectedChat, windows: Window[], documents: ChatDocuments, now: Date, viewerIdentityIds: readonly string[], authorization?: ChatArchiveBackendAuthorization) {
    const cursor = decodeCursor(request);
    const snapshot = cursor?.asOf ? new Date(cursor.asOf)
      : 'snapshot' in request && request.snapshot ? new Date(request.snapshot) : now;
    if (snapshot > now) throw new ChatArchiveWebError(400, 'invalid_snapshot', 'Invalid page snapshot.');
    const order = request.order ?? 'desc';
    const backward = cursor?.d === 'backward';
    const queryOrder = backward ? (order === 'desc' ? 'asc' : 'desc') : order;
    const seek = queryOrder === 'desc' ? 'lt' : 'gt';
    const { where, canonical, filters } = documents;
    const selectedWhere = { AND: [where, { firstArchivedAt: { lte: snapshot } }] };
    const selectedFilters = { ...filters, snapshot };
    const total = canonical ? await canonical.count(selectedFilters)
      : await this.options.db.waMessageSearchDocument.count({ where: selectedWhere });
    const mediaTotal = request.op === 'view' && request.includeMediaTotal
      ? canonical ? await canonical.count({ ...selectedFilters, mediaOnly: true })
        : await this.options.db.waMessageSearchDocument.count({ where: { AND: [selectedWhere, { message: { is: { hasMedia: true } } }] } })
      : undefined;
    const rows = canonical ? await canonical.page({ ...selectedFilters,
      seek: cursor ? { at: new Date(cursor.t), id: cursor.id, direction: seek } : undefined }, queryOrder, (request.pageSize ?? 50) + 1)
      : await this.options.db.waMessageSearchDocument.findMany({
        where: { AND: [selectedWhere, ...(cursor ? [{ OR: [{ paginationTimestamp: { [seek]: new Date(cursor.t) } }, { paginationTimestamp: new Date(cursor.t), id: { [seek]: cursor.id } }] }] : [])] },
        select: { id: true, timestamp: true, paginationTimestamp: true },
        orderBy: [{ paginationTimestamp: queryOrder }, { id: queryOrder }], take: (request.pageSize ?? 50) + 1
      });
    const page = rows.slice(0, request.pageSize ?? 50);
    if (backward) page.reverse();
    const details = await this.details(page, chat, windows, documents, now, request.until, snapshot);
    const metadata = { schemaVersion: 1 as const, total, ...(mediaTotal !== undefined ? { mediaTotal } : {}),
      pageInfo: bidirectionalPageInfo(request, page, rows.length > page.length, snapshot, Boolean(cursor), backward) };
    if (request.op === 'view') {
      // Opening history must not export the entire conversation. Reuse the exact
      // rich renderer on this authorized page, including its safe embedded media.
      const avatarDataUrls = await this.archiveFor(windows).avatarDataUrlsForMessages(details, {
        maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS, prioritizeMessageOrder: true
      });
      const document = await this.options.exporter.exportAuthorizedMessages({
        avatarDataUrls,
        chatId: chat.id, chatTitle: chatMetadata(chat, windows).title, format: 'html',
        messages: details.map(detail => sanitizedExportMessage(detail, chat.id, now)), maxBytes: MAX_BINARY_BYTES,
        viewerIdentityIds,
        privateViewerPerspective: chat.context === 'PRIVATE',
        order, presentation: request.presentation, locale: request.locale,
        deferredMedia: request.deferredMedia, generatedAt: snapshot,
        ...(request.includeTimelineEvents && request.since ? {
          liveEventTargets: true,
          transcriptSince: new Date(request.since),
          ...(request.until ? { transcriptUntil: new Date(request.until) } : {})
        } : {})
      });
      await this.assertStillAuthorized(request, windows, authorization);
      const body = { ...metadata, html: document.buffer.toString('utf8') };
      return request.deferredMedia ? browserArchivePage(body, details, request.knownRevision) : body;
    }
    if ('personal' in request.selection) await this.assertStillAuthorized(request, windows, authorization);
    const viewer = new Set(viewerIdentityIds);
    const items = { ...metadata, items: details.map(detail =>
      this.project(detail, chat.id, PREVIEW_CHARACTERS, now, viewer, chat.context === 'PRIVATE')) };
    if (request.pageSize !== 1 || cursor || request.query || order !== 'desc') return items;
    const head = page[0];
    const chatWindows = windows.filter(window => window.chatId === chat.chatId);
    const activity = await this.archiveFor(chatWindows).latestChatActivity({
      chatId: chat.chatId,
      memberVisibility: { windows: chatWindows, documents: documents.base },
      ...(head ? { message: { id: head.id, at: head.timestamp } } : {})
    });
    return activity ? { ...items, activity } : items;
  }

  /** Old targets stay in the live page when a reaction or object-state row moved inside since/until. */
  private async withTimelineEventTargets(
    documents: ChatDocuments,
    request: Extract<ChatArchiveWebRequest, { op: 'view' }>,
    windows: readonly Window[]
  ): Promise<ChatDocuments> {
    if (!request.since && !request.until) return documents;
    const since = request.since ? new Date(request.since) : undefined;
    const until = request.until ? new Date(request.until) : undefined;
    const chatId = windows[0]!.chatId;
    const targets = await this.archiveFor(windows).visibleTimelineTargetWaMsgIds({
      chatId,
      ...(since ? { since } : {}),
      ...(until ? { until } : {})
    });
    if (!targets.length && !since) return documents;
    const { where } = documents;
    const and = Array.isArray(where.AND) ? where.AND.filter((clause) => !clause || !('timestamp' in clause)) : [where];
    const window = { ...(since ? { gte: since } : {}), ...(until ? { lt: until } : {}) };
    return {
      ...documents, filters: { ...documents.filters, includeLiveArrivals: Boolean(since),
        timelineTargetKeys: targets.map(id => archiveMessageKey(chatId, id)) },
      where: { AND: [
        ...and,
        { OR: [{ timestamp: window }, ...(since ? [archiveLiveOverlap(since)] : []),
          ...(targets.length ? [{ message: { waMsgId: { in: targets } } }] : [])] }
      ] }
    };
  }

  private async mediaView(request: Extract<ChatArchiveWebRequest, { op: 'media-view' }>, chat: SelectedChat,
    windows: Window[], documents: ChatDocuments, now: Date,
    viewerIdentityIds: readonly string[], authorization?: ChatArchiveBackendAuthorization) {
    const cursor = decodeCursor(request);
    const snapshot = cursor?.asOf ? new Date(cursor.asOf) : request.snapshot ? new Date(request.snapshot) : now;
    if (snapshot > now) throw new ChatArchiveWebError(400, 'invalid_snapshot', 'Invalid page snapshot.');
    const order = request.order ?? 'desc';
    const backward = cursor?.d === 'backward';
    const queryOrder = backward ? (order === 'desc' ? 'asc' : 'desc') : order;
    const seek = queryOrder === 'desc' ? 'lt' : 'gt';
    const { where, canonical, filters } = documents;
    const selectedWhere: Prisma.WaMessageSearchDocumentWhereInput = {
      AND: [where, { firstArchivedAt: { lte: snapshot } }, { message: { is: { hasMedia: true } } }]
    };
    const pageSize = request.pageSize ?? DEFAULT_MEDIA_PAGE_SIZE;
    const selectedFilters = { ...filters, snapshot, mediaOnly: true };
    const total = canonical ? await canonical.count(selectedFilters)
      : await this.options.db.waMessageSearchDocument.count({ where: selectedWhere });
    const rows = canonical ? await canonical.page({ ...selectedFilters,
      seek: cursor ? { at: new Date(cursor.t), id: cursor.id, direction: seek } : undefined }, queryOrder, pageSize + 1)
      : await this.options.db.waMessageSearchDocument.findMany({
      where: { AND: [selectedWhere, ...(cursor ? [{ OR: [
        { paginationTimestamp: { [seek]: new Date(cursor.t) } },
        { paginationTimestamp: new Date(cursor.t), id: { [seek]: cursor.id } }
      ] }] : [])] },
      select: { id: true, timestamp: true, paginationTimestamp: true },
      orderBy: [{ paginationTimestamp: queryOrder }, { id: queryOrder }],
      take: pageSize + 1
    });
    const page = rows.slice(0, pageSize);
    if (backward) page.reverse();
    const details = await this.details(page, chat, windows, documents, now, request.until, snapshot);
    const mediaDetails = await this.withUnavailableMedia(details, now);
    const avatarDataUrls = await this.archiveFor(windows).avatarDataUrlsForMessages(mediaDetails, {
      maxDataUrlCharacters: MAX_EMBEDDED_AVATAR_DATA_URL_CHARS, prioritizeMessageOrder: true
    });
    const document = await this.options.exporter.exportAuthorizedMessages({
      chatId: chat.id,
      chatTitle: chatMetadata(chat, windows).title,
      format: 'html',
      messages: mediaDetails.map(detail => sanitizedExportMessage(detail, chat.id, now, true)),
      avatarDataUrls,
      viewerIdentityIds,
      privateViewerPerspective: chat.context === 'PRIVATE',
      maxBytes: MAX_BINARY_BYTES,
      order,
      presentation: request.presentation,
      locale: request.locale,
      mediaBrowser: true, deferredMedia: request.deferredMedia, generatedAt: snapshot
    });
    await this.assertStillAuthorized(request, windows, authorization);
    const body = {
      schemaVersion: 1 as const,
      total,
      pageInfo: bidirectionalPageInfo(request, page, rows.length > page.length, snapshot, Boolean(cursor), backward),
      html: document.buffer.toString('utf8')
    };
    return request.deferredMedia ? browserArchivePage(body, mediaDetails, request.knownRevision) : body;
  }

  private async withUnavailableMedia(details: ChatArchiveSearchResult[], now: Date): Promise<ChatArchiveSearchResult[]> {
    const documentIds = details.map(detail => detail.searchDocumentId);
    if (!documentIds.length) return details;
    const rows = await this.options.db.waMessageMedia.findMany({
      where: {
        // The documents were authorized by the caller's windows, possibly across a community's bots.
        message: { is: { searchDocument: { is: { id: { in: documentIds } } } } }
      },
      select: {
        id: true,
        filename: true,
        mimeType: true,
        sizeBytes: true,
        sha256: true,
        storageKey: true,
        retentionClass: true,
        expiresAt: true,
        storedAt: true,
        redactedAt: true,
        message: { select: { searchDocument: { select: { id: true } } } }
      },
      orderBy: { storedAt: 'asc' }
    });
    const byDocument = new Map<string, ChatArchiveMediaSummary[]>();
    for (const row of rows) {
      const documentId = row.message.searchDocument?.id;
      if (!documentId) continue;
      const expired = Boolean(row.redactedAt || (row.expiresAt && row.expiresAt <= now));
      const availability: NonNullable<ChatArchiveMediaSummary['availability']> = expired
        ? 'expired'
        : row.storageKey
          ? 'retained'
          : row.retentionClass === 'METADATA_ONLY' && (row.sizeBytes ?? 0) > MAX_STORED_MEDIA_BYTES
            ? 'oversized'
            : 'unavailable';
      const media: ChatArchiveMediaSummary = {
        id: row.id,
        filename: row.filename,
        mimeType: row.mimeType,
        sizeBytes: row.sizeBytes,
        sha256: row.sha256,
        retentionClass: row.retentionClass,
        expiresAt: row.expiresAt,
        storedAt: row.storedAt,
        hasBinary: availability === 'retained',
        availability
      };
      const list = byDocument.get(documentId) ?? [];
      list.push(media);
      byDocument.set(documentId, list);
    }
    return details.map(detail => {
      const media = byDocument.get(detail.searchDocumentId);
      if (media?.length) return { ...detail, media };
      if (!detail.hasMedia) return detail;
      return { ...detail, media: [{
        id: `missing_${detail.searchDocumentId}`,
        retentionClass: 'CAPTURE_MISSING',
        storedAt: detail.timestamp,
        hasBinary: false,
        availability: 'capture_missing'
      }] };
    });
  }

  private async loadDetails(rows: { id: string; timestamp: Date; runtimeBindingId?: string }[], chat: SelectedChat, windows: Window[], now: Date, until?: string, snapshotAt?: Date): Promise<Map<string, ChatArchiveSearchResult>> {
    const groups = new Map<number, { cutoff: Date; rows: typeof rows }>();
    for (const row of rows) {
      const cutoff = this.detailCutoff(row, chat, windows, now, until);
      const group = groups.get(cutoff.getTime()) ?? { cutoff, rows: [] };
      group.rows.push(row); groups.set(cutoff.getTime(), group);
    }
    const byId = new Map<string, ChatArchiveSearchResult>();
    for (const group of groups.values()) {
      for (const detail of await this.archiveFor(windows).getMessageDetails({ chatId: chat.chatId,
        searchDocumentIds: group.rows.map(row => row.id), includeExpired: false, includeCommunityRootGroups: true, now, snapshotAt, stateAsOf: group.cutoff, resolveReplyCopies: false, albumWindows: windows })) byId.set(detail.searchDocumentId, detail);
    }
    return byId;
  }

  private async details(rows: { id: string; timestamp: Date; runtimeBindingId?: string }[], chat: SelectedChat, windows: Window[], documents: ChatDocuments, now: Date, until?: string, snapshot?: Date): Promise<ChatArchiveSearchResult[]> {
    const chatWindows = windows.filter(window => window.chatId === chat.chatId);
    const byId = await this.loadDetails(rows, chat, chatWindows, now, until, snapshot);
    const ordered = rows.map(row => { const detail = byId.get(row.id); if (!detail) throw notFound(); return detail; });
    const targetIds = [...new Set(ordered.flatMap(detail => detail.replyTo ? [detail.replyTo.messageId] : []))];
    const targetKey = (id: string) => documents.canonical ? archiveMessageKey(chat.chatId, id) : id;
    const targetKeys = [...new Set(targetIds.map(targetKey))];
    const targetRows = !targetKeys.length ? [] : documents.canonical
      ? await documents.canonical.page({ targetKeys, snapshot }, 'asc', targetKeys.length)
      : await this.replyOriginalRows(chat, chatWindows, documents.base, targetKeys, snapshot);
    const targetDetails = await this.loadDetails(targetRows, chat, chatWindows, now, until, snapshot);
    const targetsById = new Map(targetRows.flatMap(target => {
      const detail = targetDetails.get(target.id);
      return detail ? [[target.messageKey, detail] as const] : [];
    }));
    return ordered.map(detail => {
      const { replyTo, ...safe } = detail;
      const target = replyTo ? targetsById.get(targetKey(replyTo.messageId)) : undefined;
      return target && replyTo ? { ...safe, replyTo: { messageId: target.searchDocumentId,
        bodyText: publicMessageText(target.bodyText, target.mentions), messageType: target.messageType,
        authorIdentity: target.authorIdentity ?? replyTo.authorIdentity, hasMedia: target.hasMedia } } : safe;
    });
  }

  private async replyOriginalRows(chat: SelectedChat, windows: Window[], base: Prisma.WaMessageSearchDocumentWhereInput,
    keys: string[], snapshot?: Date) {
    const deletionTypes = ['message_deleted', 'revoked'];
    const rows = await this.options.db.waMessage.findMany({
      where: { chatId: chat.chatId, runtimeBindingId: { in: windowBindings(windows) }, OR: [
        { waMsgId: { in: keys }, messageType: { notIn: deletionTypes },
          OR: [{ archiveViewOnce: null }, { archiveViewOnce: false }],
          searchDocument: { is: { AND: [base, ...(snapshot ? [{ firstArchivedAt: { lte: snapshot } }] : [])] } } },
        { messageType: { in: deletionTypes }, reply: { is: { targetWaMsgId: { in: keys } } } }
      ] },
      select: { waMsgId: true, messageType: true, runtimeBindingId: true, reply: { select: { targetWaMsgId: true } },
        searchDocument: { select: { id: true, timestamp: true } } }
    });
    const deleted = new Set(rows.filter(row => deletionTypes.includes(row.messageType)).map(row => row.reply?.targetWaMsgId));
    return rows.flatMap(row => row.searchDocument && !deletionTypes.includes(row.messageType) && !deleted.has(row.waMsgId)
      ? [{ ...row.searchDocument, runtimeBindingId: row.runtimeBindingId, messageKey: row.waMsgId }] : []);
  }

  private detailCutoff(row: { timestamp: Date; runtimeBindingId?: string }, chat: SelectedChat, windows: Window[], now: Date, until?: string): Date {
    const applicable = windows.filter(window => window.chatId === chat.chatId
      && (!row.runtimeBindingId || window.runtimeBindingId === row.runtimeBindingId)
      && (!window.validFrom || row.timestamp >= window.validFrom) && (!window.validUntil || row.timestamp < window.validUntil));
    if (!applicable.length) throw notFound();
    return new Date(Math.min(now.getTime(), until ? new Date(until).getTime() - 1 : now.getTime(), Math.max(...applicable.map(window => window.validUntil ? window.validUntil.getTime() - 1 : now.getTime()))));
  }

  private project(detail: ChatArchiveSearchResult, chatId: string, maxText: number, now: Date,
    viewer: ReadonlySet<string>, direct: boolean): ChatArchiveWebMessage {
    const text = publicMessageText(detail.bodyText, detail.mentions);
    return { id: detail.searchDocumentId, chatId, sentAt: detail.timestamp.toISOString(), author: { name: authorName(detail) }, fromMe: isArchiveViewerMessage(detail, viewer, direct), type: detail.messageType, text: text.slice(0, maxText), textTruncated: text.length > maxText,
      media: (detail.media ?? []).filter(media => media.hasBinary && (!media.expiresAt || media.expiresAt > now)).map(media => ({ id: media.id, mimeType: normalizedArchiveMediaMimeType(media.mimeType), ...(media.filename ? { filename: media.filename } : {}), ...(media.sizeBytes !== undefined && media.sizeBytes !== null ? { sizeBytes: media.sizeBytes } : {}) })),
      ...(detail.replyTo ? { reply: { messageId: detail.replyTo.messageId, text: (detail.replyTo.bodyText ?? '').slice(0, PREVIEW_CHARACTERS), authorName: detail.replyTo.authorIdentity?.displayName || 'WhatsApp' } } : {}),
      ...publicObjectView(detail)
    };
  }

  private async stickerDecision(
    request: Extract<ChatArchiveWebRequest, { op: 'message' | 'send-sticker' | 'send-sticker-pack' }>,
    archiveChatId: string,
    grants: Grants,
    message: ArchivedStickerMessage,
    now: Date,
    archiveBindingId?: string
  ): Promise<ArchivedStickerDecision> {
    if (!this.archivedStickers || !('unitId' in request.selection) || grants.retainedGroupIds?.has(request.selection.unitId)) return { result: 'refused' };
    const host = this.archivedStickers;
    const { unitId } = request.selection;
    const decide = () => decideArchivedSticker(host, {
      message, archiveChatId, identityIds: grants.identityIds, unitIds: [unitId], now,
      intent: request.op === 'message' ? 'offer' : 'send',
      ...(request.op === 'send-sticker-pack' && request.mediaIds ? { mediaIds: request.mediaIds } : {})
    });
    const mediaIds = new Set(message.media?.map(media => media.id));
    const decision = archiveBindingId && host.withAuthorizedMedia
      ? host.withAuthorizedMedia({ archiveBindingId, unitId, archiveChatId, mediaIds }, decide)
      : decide();
    return decision.catch((error: unknown) => {
      logger.warn({ reason: error instanceof Error ? error.message : 'archived-sticker' }, 'Archived sticker action failed');
      return { result: 'refused' as const };
    });
  }

  private stickerActions(decision: ArchivedStickerDecision, locale: 'en' | 'pt-PT' | undefined): { actions?: [{ id: ArchivedStickerDecision['action'] & string; label: string }] } {
    if (decision.result !== 'offered' || !decision.action) return {};
    const label = decision.action === 'send-sticker-pack' ? archivedStickerPackActionLabel(locale) : archivedStickerActionLabel(locale);
    return { actions: [{ id: decision.action, label }] };
  }

  private stickerSendResult(op: 'send-sticker' | 'send-sticker-pack', decision: ArchivedStickerDecision): ChatArchiveWebResult {
    const matched = decision.action === op;
    const result = matched && (decision.result === 'sent' || decision.result === 'already-sent') ? decision.result : 'refused';
    return { kind: 'json', body: { schemaVersion: 1, result } };
  }

  /** Menu payload for a sticker or pack. It is not the full archive detail. */
  private actionProjection(row: {
    id: string; timestamp: Date; fromMe: boolean; messageType: string; bodyText: string;
    message: { media: Array<{ id: string; filename: string | null; mimeType: string | null; sizeBytes: number | null; storageKey: string | null; expiresAt: Date | null; redactedAt: Date | null }> } | null;
  }, chatId: string, now: Date): ChatArchiveWebMessage {
    const text = row.bodyText ?? '';
    const media = (row.message?.media ?? []).filter((item) => !item.redactedAt && item.storageKey && (!item.expiresAt || item.expiresAt > now));
    return {
      id: row.id, chatId, sentAt: row.timestamp.toISOString(),
      author: { name: row.fromMe ? 'Topo & Maré' : 'WhatsApp' },
      fromMe: row.fromMe, type: row.messageType, text: text.slice(0, DETAIL_CHARACTERS), textTruncated: text.length > DETAIL_CHARACTERS,
      media: media.map((item) => ({
        id: item.id, mimeType: normalizedArchiveMediaMimeType(item.mimeType),
        ...(item.filename ? { filename: item.filename } : {}),
        ...(item.sizeBytes !== undefined && item.sizeBytes !== null ? { sizeBytes: item.sizeBytes } : {})
      }))
    };
  }

  private async assertStillAuthorized(request: Extract<ChatArchiveWebRequest, { selection: ChatArchiveWebSelection }>, expected: Window[], authorization?: ChatArchiveBackendAuthorization) {
    const now = this.options.now?.() ?? new Date();
    const current = await this.windows(request.selection, await this.grants(request.actor, now, authorization), now);
    // windows() already applies current hidden-group membership. Observation
    // timestamps and display labels are not permissions and can refresh mid-read.
    const authority = (values: Window[]) => values.map(value => JSON.stringify({ chatId: value.chatId, runtimeBindingId: value.runtimeBindingId,
      validFrom: value.validFrom, validUntil: value.validUntil })).sort();
    const currentAuthority = authority(current);
    const expectedAuthority = authority(expected);
    if ('personal' in request.selection) {
      if (!expectedAuthority.every(window => currentAuthority.includes(window))) throw notFound();
    } else if (JSON.stringify(currentAuthority) !== JSON.stringify(expectedAuthority)) throw notFound();
  }
}

function chatMetadata(chat: SelectedChat, windows: Window[]): { title: string; retired: boolean } {
  if (chat.context === 'PRIVATE') return { title: chat.binding?.account.displayName || chat.binding?.displayName || 'WhatsApp', retired: false };
  const selected = windows.filter(window => window.chatId === chat.chatId);
  const retired = chat.context === 'GROUP' && (chat.group?.enrollmentStatus !== 'ENROLLED' || !selected.some(window => window.validUntil === null));
  if (!retired) return { title: chat.displayName || chat.group?.displayName || 'WhatsApp', retired };
  selected.sort((left, right) => (right.validUntil?.getTime() ?? Number.MAX_SAFE_INTEGER) - (left.validUntil?.getTime() ?? Number.MAX_SAFE_INTEGER));
  return { title: selected.find(window => window.displayName)?.displayName || 'WhatsApp', retired };
}
function archiveFilters(input: object): CanonicalArchiveFilters {
  const { query, since, until } = input as CanonicalArchiveFilters;
  return { query, since, until };
}
function filterPredicates(input: object): Prisma.WaMessageSearchDocumentWhereInput[] {
  const request = archiveFilters(input);
  if (request.since && request.until && request.since >= request.until) throw new ChatArchiveWebError(400, 'invalid_range', 'The start date must precede the end date.');
  return [
    ...(request.query ? [{ searchText: { contains: request.query, mode: 'insensitive' as const } }] : []),
    ...(request.since || request.until ? [{ timestamp: { ...(request.since ? { gte: new Date(request.since) } : {}), ...(request.until ? { lt: new Date(request.until) } : {}) } }] : [])
  ];
}
function authorName(detail: ChatArchiveSearchResult): string { return detail.authorIdentity?.displayName || (detail.fromMe ? 'Topo & Maré' : 'WhatsApp'); }
function publicIdentity(identity: ChatArchiveAuthorIdentity | undefined, fallbackName: string, identityId: string): ChatArchiveAuthorIdentity {
  return { identityId: identity?.identityId || identityId,
    displayName: identity?.displayName?.trim() || fallbackName, wids: [], lids: [], aliases: [] };
}
const cursorSchema = z.object({ v: z.union([z.literal(1), z.literal(2), z.literal(3)]), d: z.enum(['forward', 'backward']).optional(), asOf: z.string().datetime().optional(), hash: z.string(), id: z.string().min(1).max(160), t: z.string().datetime() }).strict();
function filterHash(request: ChatArchiveWebRequest, legacy = false) {
  const { cursor: _cursor, pageSize: _pageSize, ...rest } = request as ChatArchiveWebRequest & { cursor?: string; pageSize?: number };
  if (rest.op === 'view' || rest.op === 'messages' || rest.op === 'media-view') {
    // Old cursors were descending and predate the presentation fields. They
    // remain valid in the shared reader but must never be reused ascending.
    if (legacy) {
      if (rest.order && rest.order !== 'desc') throw new Error('Legacy cursor order differs');
      delete rest.order;
    } else rest.order = rest.order ?? 'desc';
    if (rest.op === 'view') { delete rest.locale; delete rest.presentation; delete rest.includeMediaTotal; delete rest.deferredMedia; delete rest.knownRevision; delete rest.snapshot; }
    if (rest.op === 'media-view') { delete rest.locale; delete rest.presentation; delete rest.deferredMedia; delete rest.knownRevision; delete rest.snapshot; }
  }
  return createHash('sha256').update(JSON.stringify(rest)).digest('hex');
}
function decodeCursor(request: ChatArchiveWebRequest & { cursor?: string | undefined }) {
  if (!request.cursor) return null;
  try { const value = cursorSchema.parse(JSON.parse(Buffer.from(request.cursor, 'base64url').toString('utf8'))); if (value.hash !== filterHash(request, value.v === 1)) throw new Error(); return value; } catch { throw new ChatArchiveWebError(400, 'invalid_cursor', 'This page reference is invalid.'); }
}
function pageInfo(request: ChatArchiveWebRequest, id: string | undefined, t: string | undefined, hasNextPage: boolean, snapshot?: Date) { return { hasNextPage, nextCursor: hasNextPage && id && t ? Buffer.from(JSON.stringify({ v: 2, ...(snapshot ? { asOf: snapshot.toISOString() } : {}), hash: filterHash(request), id, t })).toString('base64url') : null }; }
function encodePageCursor(request: ChatArchiveWebRequest, id: string, t: string, snapshot: Date, d: 'forward' | 'backward' = 'forward') {
  return Buffer.from(JSON.stringify({ v: 3, d, asOf: snapshot.toISOString(), hash: filterHash(request), id, t })).toString('base64url');
}
function bidirectionalPageInfo(request: ChatArchiveWebRequest, rows: Array<{ id: string; timestamp: Date; paginationTimestamp?: Date }>,
  more: boolean, snapshot: Date, hasCursor: boolean, backward: boolean) {
  const first = rows[0]; const last = rows.at(-1);
  const hasNextPage = backward ? hasCursor : more;
  const hasPreviousPage = backward ? more : hasCursor;
  return { hasNextPage, hasPreviousPage, snapshot: snapshot.toISOString(),
    nextCursor: hasNextPage && last ? encodePageCursor(request, last.id, (last.paginationTimestamp ?? last.timestamp).toISOString(), snapshot) : null,
    previousCursor: hasPreviousPage && first ? encodePageCursor(request, first.id, (first.paginationTimestamp ?? first.timestamp).toISOString(), snapshot, 'backward') : null };
}
function publicObjectView(detail: ChatArchiveSearchResult): { objectView?: ChatArchiveWebMessage['objectView'] } {
  const view = detail.objectView;
  if (!view || view.kind === 'unsupported') return {};
  if (view.kind === 'poll') return { objectView: { kind: 'poll', question: view.question, totalVoters: view.totalVoters, options: view.options.map(option => ({ id: option.id, name: option.name, voteCount: option.voteCount })) } };
  if (view.kind === 'location' && (view.location.latitude === undefined || view.location.longitude === undefined)) return {};
  if (view.kind === 'location') return { objectView: { kind: 'location', latitude: view.location.latitude!, longitude: view.location.longitude!, ...(view.location.name ? { name: view.location.name } : {}), ...(view.location.address ? { address: view.location.address } : {}), live: view.live } };
  if (view.kind === 'event') return { objectView: { kind: 'event', title: view.title, cancelled: view.cancelled, ...(view.description ? { description: view.description } : {}), ...(view.startsAt ? { startsAt: view.startsAt } : {}), ...(view.endsAt ? { endsAt: view.endsAt } : {}), ...(view.rsvp ? { rsvp: { going: view.rsvp.going, notGoing: view.rsvp.notGoing, maybe: view.rsvp.maybe } } : {}) } };
  if (view.kind === 'contacts') return { objectView: { kind: 'contacts', contacts: view.contacts.map(contact => ({ ...(contact.displayName ? { displayName: contact.displayName } : {}), phones: contact.phones })) } };
  if (view.kind === 'sticker_pack') return { objectView: { kind: 'sticker_pack', ...(view.name ? { name: view.name } : {}), ...(view.publisher ? { publisher: view.publisher } : {}), stickerCount: view.stickers.length, ...(view.thumbnailMediaId ? { thumbnailMediaId: view.thumbnailMediaId } : {}), stickers: view.stickers.map(sticker => ({ ...(sticker.mediaId ? { mediaId: sticker.mediaId } : {}), ...(sticker.emoji ? { emoji: sticker.emoji } : {}), ...(sticker.animated ? { animated: true } : {}), ...(sticker.lottie ? { lottie: true } : {}) })) } };
  if (view.kind === 'video_note') return { objectView: { kind: 'video_note' } };
  if (view.kind === 'prompt') return { objectView: { kind: 'prompt', controlType: view.controlType, ...(view.title ? { title: view.title } : {}), ...(view.text ? { text: view.text } : {}), ...(view.footer ? { footer: view.footer } : {}), ...(view.actionLabel ? { actionLabel: view.actionLabel } : {}), options: view.options } };
  if (view.kind === 'group_invite') return { objectView: { kind: 'group_invite', ...(view.groupName ? { groupName: view.groupName } : {}), ...(view.caption ? { caption: view.caption } : {}), ...(view.thumbnailMediaId ? { thumbnailMediaId: view.thumbnailMediaId } : {}) } };
  if (view.kind === 'call_log') return { objectView: { kind: 'call_log', callType: view.callType, ...(view.outcome ? { outcome: view.outcome } : {}), ...(view.durationSeconds !== undefined ? { durationSeconds: view.durationSeconds } : {}) } };
  if (view.kind === 'scheduled_call') return { objectView: { kind: 'scheduled_call', ...(view.title ? { title: view.title } : {}), ...(view.scheduledAt ? { scheduledAt: view.scheduledAt } : {}) } };
  if (view.kind === 'product') return { objectView: { kind: 'product', ...(view.title ? { title: view.title } : {}), ...(view.description ? { description: view.description } : {}), ...(view.price ? { price: view.price } : {}) } };
  if (view.kind === 'order') return { objectView: { kind: 'order', ...(view.title ? { title: view.title } : {}), ...(view.message ? { message: view.message } : {}), ...(view.itemCount !== undefined ? { itemCount: view.itemCount } : {}), ...(view.status ? { status: view.status } : {}), ...(view.price ? { price: view.price } : {}), ...(view.thumbnailMediaId ? { thumbnailMediaId: view.thumbnailMediaId } : {}) } };
  return { objectView: { kind: 'interactive_response', label: view.selectedLabel || '' } };
}
function sanitizedExportMessage(detail: ChatArchiveSearchResult, chatId: string, now: Date,
  includeUnavailableMedia = false): ChatArchiveSearchResult {
  // An unresolved author has a public label, but no stable speaker identity.
  const identity = publicIdentity(detail.authorIdentity, authorName(detail), '');
  const actorIds = new Map<string, string>();
  const publicActorId = (event: NonNullable<ChatArchiveSearchResult['objectStateEvents']>[number], index: number) => {
    if (!event.actorWid) return null;
    const key = event.actorIdentity?.identityId || event.actorWid;
    const existing = actorIds.get(key);
    if (existing) return existing;
    const value = `${detail.searchDocumentId}_actor_${index}`;
    actorIds.set(key, value);
    return value;
  };
  return { searchDocumentId: detail.searchDocumentId, waMessageId: detail.searchDocumentId,
    waMsgId: detail.searchDocumentId, chatId, authorIdentity: identity, fromMe: detail.fromMe,
    timestamp: detail.timestamp, firstArchivedAt: detail.firstArchivedAt, messageType: detail.messageType,
    ...(detail.archiveContent ? { archiveContent: detail.archiveContent } : {}),
    ...(detail.archiveDisposition ? { archiveDisposition: detail.archiveDisposition } : {}),
    bodyText: publicMessageText(detail.bodyText, detail.mentions), mentions: [],
    reactions: detail.reactions.map((reaction, index) => ({ sourceMessageId: `${detail.searchDocumentId}_reaction_${index}`,
      reactorWid: `${detail.searchDocumentId}_reactor_${index}`,
      reactorIdentity: publicIdentity(reaction.reactorIdentity, 'Unknown participant', `${detail.searchDocumentId}_reaction_identity_${index}`),
      emoji: reaction.emoji, removed: reaction.removed, timestamp: reaction.timestamp })),
    ...(detail.reactionsChangedAt ? { reactionsChangedAt: detail.reactionsChangedAt } : {}), hasMedia: detail.hasMedia,
    media: includeUnavailableMedia
      ? (detail.media ?? [])
      : (detail.media ?? []).filter(media => !media.expiresAt || media.expiresAt > now),
    ...(detail.replyTo ? { replyTo: { messageId: detail.replyTo.messageId, bodyText: detail.replyTo.bodyText,
      messageType: detail.replyTo.messageType,
      authorIdentity: publicIdentity(detail.replyTo.authorIdentity, 'WhatsApp', `${detail.searchDocumentId}_reply_identity`),
      hasMedia: detail.replyTo.hasMedia } } : {}),
    ...(detail.objectStateEvents ? { objectStateEvents: detail.objectStateEvents.map((event, index) => {
      const actorWid = publicActorId(event, index);
      return { id: `${detail.searchDocumentId}_activity_${index}`,
        sourceWaMsgId: `${detail.searchDocumentId}_activity_${index}`, targetWaMsgId: detail.searchDocumentId,
        eventKind: event.eventKind, actorWid,
        ...(actorWid ? { actorIdentity: publicIdentity(event.actorIdentity, 'Unknown participant', `${detail.searchDocumentId}_activity_identity_${index}`) } : {}),
        payload: event.payload, occurredAt: event.occurredAt, removed: event.removed };
    }) } : {}),
    ...(detail.objectView ? { objectView: detail.objectView.kind === 'poll'
      ? { ...detail.objectView, options: detail.objectView.options.map((option, optionIndex) => ({ ...option,
          voters: option.voters.map((voter, voterIndex) => ({ wid: `${detail.searchDocumentId}_voter_${optionIndex}_${voterIndex}`,
            displayName: voter.displayName?.trim() || 'Unknown participant' })) })) }
      : detail.objectView.kind === 'event' && detail.objectView.rsvp
        ? { ...detail.objectView, rsvp: { ...detail.objectView.rsvp,
            responses: detail.objectView.rsvp.responses.map((response, responseIndex) => ({ ...response,
              wid: `${detail.searchDocumentId}_rsvp_${responseIndex}`,
              displayName: response.displayName?.trim() || 'Unknown participant' })) } }
        : detail.objectView } : {})
  };
}
