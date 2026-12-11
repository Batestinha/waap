import { createHash } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';

interface BackfillInput {
  runtimeBindingId: string;
  whatsAppAccountId: string;
  chats: Array<{ chatId: string; groupId: string | null }>;
  groups: Array<{ id: string; chatId: string; displayName?: string; enrollmentStatus: string; updatedAt: Date; scopeIds: string[] }>;
  audits: Array<{ id: string; groupId: string | null; action: string; createdAt: Date; targetJson: unknown }>;
}
export interface ArchiveScopeHistoryLink {
  whatsAppAccountId: string; runtimeBindingId: string; chatId: string; scopeId: string;
  displayName: string | null;
  validFrom: Date | null; validUntil: Date | null; provenance: string; evidenceKey: string;
}

/** Recover only explicit scope evidence. Names, current users and GLOBAL scopes are never evidence. */
export function buildArchiveScopeBackfill(input: BackfillInput): { links: ArchiveScopeHistoryLink[]; unresolvedChatIds: string[] } {
  const chats = new Set(input.chats.map(chat => chat.chatId));
  const groups = new Map(input.groups.map(group => [group.id, group]));
  const links: ArchiveScopeHistoryLink[] = [];
  const add = (chatId: string, scopeId: string, validUntil: Date | null, provenance: string, displayName: string | null) => {
    if (!chats.has(chatId) || !scopeId.trim()) return;
    const evidenceKey = createHash('sha256').update(JSON.stringify([input.runtimeBindingId, chatId, scopeId, provenance])).digest('hex');
    links.push({ whatsAppAccountId: input.whatsAppAccountId, runtimeBindingId: input.runtimeBindingId, chatId, scopeId, displayName, validFrom: null, validUntil, provenance, evidenceKey });
  };
  for (const group of input.groups) {
    for (const scopeId of group.scopeIds) add(group.chatId, scopeId, group.enrollmentStatus === 'ENROLLED' ? null : group.updatedAt, 'existing-scope-link', group.displayName ?? null);
  }
  for (const audit of input.audits) {
    if (!['group.deletedFromManagement', 'group.unenrolled'].includes(audit.action)) continue;
    if (!audit.targetJson || typeof audit.targetJson !== 'object' || Array.isArray(audit.targetJson)) continue;
    const target = audit.targetJson as Record<string, unknown>;
    const group = audit.groupId ? groups.get(audit.groupId) : undefined;
    if (target.runtimeBindingId !== input.runtimeBindingId && !group) continue;
    if (typeof target.runtimeBindingId === 'string' && target.runtimeBindingId !== input.runtimeBindingId) continue;
    const chatId = typeof target.chatId === 'string' ? target.chatId : group?.chatId;
    if (!chatId || (group && group.chatId !== chatId)) continue;
    const scopes = target.previousScopeIds ?? target.detachedScopeIds;
    if (!Array.isArray(scopes)) continue;
    for (const scopeId of scopes) if (typeof scopeId === 'string') add(chatId, scopeId, audit.createdAt, `audit:${audit.id}`, typeof target.displayName === 'string' ? target.displayName : null);
  }
  const proven = new Map<string, ArchiveScopeHistoryLink>();
  const ambiguous = new Set<string>();
  for (const link of links) {
    const key = `${link.chatId}\0${link.scopeId}`;
    const previous = proven.get(key);
    if (!previous) { proven.set(key, link); continue; }
    if (previous.provenance === 'existing-scope-link') continue;
    // Two removals alone do not prove the intervening reattachment. Grant only
    // the earliest proven closed interval and report the remaining history.
    if (previous.validUntil?.getTime() !== link.validUntil?.getTime()) ambiguous.add(link.chatId);
    if (link.validUntil && previous.validUntil && link.validUntil < previous.validUntil) proven.set(key, link);
  }
  const recovered = new Set([...proven.values()].map(link => link.chatId));
  return { links: [...proven.values()], unresolvedChatIds: [...chats].filter(chatId => !recovered.has(chatId) || ambiguous.has(chatId)).sort() };
}

export async function backfillChatArchiveScopeHistory(input: { db: PrismaClient; whatsAppAccountId: string; runtimeBindingId: string }) {
  const { db, whatsAppAccountId, runtimeBindingId } = input;
  const [chats, groups, audits, existing] = await Promise.all([
    db.waChat.findMany({ where: { runtimeBindingId, context: 'GROUP' }, select: { chatId: true, groupId: true } }),
    db.groupRegistry.findMany({ where: { runtimeBindingId }, select: { id: true, chatId: true, displayName: true, enrollmentStatus: true, updatedAt: true } }),
    db.auditLog.findMany({ where: { action: { in: ['group.deletedFromManagement', 'group.unenrolled'] }, OR: [{ group: { is: { runtimeBindingId } } }, { targetJson: { path: ['runtimeBindingId'], equals: runtimeBindingId } }] }, select: { id: true, groupId: true, action: true, createdAt: true, targetJson: true } }),
    db.waChatArchiveScopeLink.findMany({ where: { runtimeBindingId, whatsAppAccountId }, select: { chatId: true, scopeId: true, evidenceKey: true } })
  ]);
  const memberChats = await db.unitChat.findMany({ where: { chatId: { in: groups.map(group => group.chatId) } }, select: { chatId: true, unitId: true } });
  const units = new Map(memberChats.map(chat => [chat.chatId, chat.unitId]));
  const recovered = buildArchiveScopeBackfill({ whatsAppAccountId, runtimeBindingId, chats,
    groups: groups.map(group => ({ ...group, scopeIds: units.has(group.chatId) ? [units.get(group.chatId)!] : [] })), audits });
  const existingAssociations = new Set(existing.map(link => `${link.chatId}\0${link.scopeId}`));
  const candidates = recovered.links.filter(link => link.provenance.startsWith('audit:') && !existingAssociations.has(`${link.chatId}\0${link.scopeId}`));
  const result = await db.waChatArchiveScopeLink.createMany({ data: candidates, skipDuplicates: true });
  const known = new Set([...existing.map(link => link.chatId), ...recovered.links.map(link => link.chatId)]);
  const ambiguous = new Set(recovered.unresolvedChatIds.filter(chatId => recovered.links.some(link => link.chatId === chatId)));
  return { inserted: result.count, unresolvedChatIds: chats.map(chat => chat.chatId).filter(chatId => !known.has(chatId) || ambiguous.has(chatId)).sort() };
}
