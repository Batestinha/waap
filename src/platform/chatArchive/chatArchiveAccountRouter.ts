import { logger } from '../logging/logger';
import { chatArchiveBackendRequestSchema, chatArchiveWebCatalogSchema } from './chatArchiveWebContracts';
import type { ChatArchiveWebResult } from './chatArchiveWebService';

export interface ChatArchiveReader {
  read(raw: unknown): Promise<ChatArchiveWebResult>;
}

/** Units the archive site serves for another account, with the reader that holds that account's archive. */
export interface ChatArchivePeer {
  accountId: string;
  unitIds: readonly string[];
  reader: ChatArchiveReader;
}

/**
 * The archive site serves units of more than one account (USER 12-14: "Archive serves GIZ's units too"). Each
 * ChatArchiveWebService reads one account, so this routes a request by its unit: the catalog merges every account's
 * units, a unit's request goes to the account that holds the unit, and personal chats stay with the primary account.
 * A peer that fails never takes the primary's answer away (USER 12-14: unrelated scopes must never block access).
 */
export function routedChatArchiveReader(input: {
  primary: ChatArchiveReader;
  peers: () => Promise<readonly ChatArchivePeer[]>;
}): ChatArchiveReader {
  return {
    async read(raw: unknown): Promise<ChatArchiveWebResult> {
      const envelope = chatArchiveBackendRequestSchema.safeParse(raw);
      if (!envelope.success) return input.primary.read(raw);
      const authorized = new Set(envelope.data.authorization.scopeIds);
      const peers = (await input.peers().catch((error: unknown) => {
        logger.warn({ error }, 'Archive peer accounts are unavailable');
        return [] as ChatArchivePeer[];
      })).filter(peer => peer.unitIds.some(id => authorized.has(id)));
      if (!peers.length) return input.primary.read(raw);
      const request = envelope.data.request;
      if (request.op !== 'catalog') {
        const scopeId = 'scopeId' in request.selection ? request.selection.scopeId : undefined;
        const owner = scopeId ? peers.find(peer => peer.unitIds.includes(scopeId)) : undefined;
        return (owner?.reader ?? input.primary).read(raw);
      }
      const answers = await Promise.allSettled([input.primary, ...peers.map(peer => peer.reader)].map(reader => reader.read(raw)));
      const catalogs = answers.map((answer, index) => {
        if (answer.status === 'rejected') {
          if (index > 0) logger.warn({ error: answer.reason, accountId: peers[index - 1]?.accountId }, 'Archive peer catalog failed');
          return undefined;
        }
        const parsed = answer.value.kind === 'json' ? chatArchiveWebCatalogSchema.safeParse(answer.value.body) : undefined;
        return parsed?.success ? parsed.data : undefined;
      });
      const [primaryCatalog] = catalogs;
      if (!catalogs.some(Boolean)) {
        const [first] = answers;
        if (first?.status === 'rejected') throw first.reason;
        return first!.value;
      }
      const scopes = new Map<string, { id: string; name: string }>();
      for (const catalog of catalogs) for (const scope of catalog?.scopes ?? []) if (!scopes.has(scope.id)) scopes.set(scope.id, scope);
      return { kind: 'json', body: { schemaVersion: 1,
        scopes: [...scopes.values()].sort((left, right) => left.name.localeCompare(right.name) || left.id.localeCompare(right.id)),
        personal: { available: primaryCatalog?.personal.available ?? false } } };
    }
  };
}
