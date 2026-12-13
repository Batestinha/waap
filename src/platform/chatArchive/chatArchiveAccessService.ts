import type { MemberReader } from './archiveMemberReader';
import type { PrismaClient } from '@prisma/client';
import { prisma } from '../db/prisma';
import { IdentityAddressService } from '../identity/identityAddressService';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../tenancy/accountTenant';
import { applyConfinements } from '../governance/access/accessRestrictionService';
import type { ChatReadConfinementSource } from '../governance/access/chatReadConfinements';
import { hostChatReadConfinements } from '../governance/access/chatReadConfinements';

export type ChatArchiveReadableChatSet =
  | { kind: 'some'; chatIds: string[] };

export interface ChatArchiveReadableScope {
  scopeId: string;
  scopeName: string;
  chatIds: string[];
}

export class ChatArchiveAccessService {
  private readonly identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>;
  private readonly confinements: ChatReadConfinementSource;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    identityAddresses?: Pick<IdentityAddressService, 'resolveStableIdentity'>,
    confinements?: ChatReadConfinementSource,
    private readonly memberReader?: MemberReader
  ) {
    this.identityAddresses = identityAddresses ?? new IdentityAddressService(db);
    this.confinements = confinements ?? hostChatReadConfinements(db, whatsAppAccountId, this.runtimeBindingId);
  }

  async readableChatsForActor(
    actorWid: string
  ): Promise<ChatArchiveReadableChatSet> {
    const identity = await this.identityAddresses.resolveStableIdentity(actorWid).catch(() => null);
    if (!identity) {
      return { kind: 'some', chatIds: [] };
    }

    const readable = await this.memberReader?.([identity.identityId]) ?? new Set<string>();
    await this.applyConfinements(identity.identityId, readable);
    return { kind: 'some', chatIds: [...readable].sort() };
  }

  /** Restrictions may only narrow the provider's decision. */
  private async applyConfinements(identityId: string, readable: Set<string>): Promise<void> {
    const confinements = await this.confinements.confinementsFor([identityId]);
    if (confinements.length === 0) return;
    const scopeIds = [...new Set(confinements.flatMap((confinement) => confinement.scopeIds))];
    const allowedGroupIds = [...new Set(confinements.flatMap((confinement) => confinement.allowedGroupIds))];
    const [links, allowed] = await Promise.all([
      this.db.unitChat.findMany({ where: { unitId: { in: scopeIds } }, select: { unitId: true, chatId: true } }),
      allowedGroupIds.length
        ? this.db.groupRegistry.findMany({
          where: { runtimeBindingId: this.runtimeBindingId, id: { in: allowedGroupIds } },
          select: { id: true, chatId: true }
        })
        : Promise.resolve([])
    ]);
    const linked = new Map<string, string[]>();
    for (const link of links) linked.set(link.unitId, [...(linked.get(link.unitId) ?? []), link.chatId]);
    applyConfinements(readable, confinements, linked, new Map(allowed.map((group) => [group.id, group.chatId])));
  }

  async canReadChat(actorWid: string, chatId: string): Promise<boolean> {
    const readable = await this.readableChatsForActor(actorWid);
    return readable.chatIds.includes(chatId);
  }

  async readableScopesForActor(
    actorWid: string
  ): Promise<ChatArchiveReadableScope[]> {
    const readable = await this.readableChatsForActor(actorWid);
    if (readable.chatIds.length === 0) {
      return [];
    }

    const observed = await this.db.groupRegistry.findMany({ where: { runtimeBindingId: this.runtimeBindingId,
      chatId: { in: readable.chatIds } }, select: { chatId: true } });
    const memberships = await this.db.unitChat.findMany({ where: { chatId: { in: observed.map(group => group.chatId) } },
      select: { chatId: true, unit: { select: { id: true, name: true } } } });
    const scopes = new Map<string, ChatArchiveReadableScope>();
    for (const { chatId, unit } of memberships) {
      const row = scopes.get(unit.id) ?? { scopeId: unit.id, scopeName: unit.name, chatIds: [] };
      row.chatIds.push(chatId);
      scopes.set(unit.id, row);
    }
    return [...scopes.values()]
      .map((scope) => ({ ...scope, chatIds: uniqueStrings(scope.chatIds).sort() }))
      .sort((left, right) => left.scopeName.localeCompare(right.scopeName) || left.scopeId.localeCompare(right.scopeId));
  }
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values)];
}
