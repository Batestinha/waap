import type { PrismaClient, UnitAccess, UnitAdmission } from '@prisma/client';
import type { PrivateContext } from './privateContextResolver';
import { activeUnit, partyFilter } from './authority';

export interface Contact extends PrivateContext {
  independent: boolean;
  admission: UnitAdmission;
  access?: UnitAccess | undefined;
  allowed: boolean;
  reply: string | null;
}

// Membership must be explicit or observed. Open access never propagates to another unit.
function member(admission: UnitAdmission, access?: UnitAccess) {
  return access === 'VERIFIED' || (admission !== 'VERIFIED' && (access === 'APPROVED' ||
    access === 'INVITED' || (access === 'REGISTERED' && admission === 'REGISTER')));
}

export async function contactsFor(db: PrismaClient, botId: string, actor?: { id: string; binding: string }, channel?: string): Promise<Contact[]> {
  const memberships = await db.crewMembership.findMany({ where: { botId } });
  const grants = { where: { identityId: actor?.id ?? '' }, select: { access: true } };
  const units = await db.unitAuthority.findMany({ where: {
    ...partyFilter(botId, memberships.map(m => m.crewId)), state: 'ACTIVE',
    unit: { kind: { in: ['COMMUNITY','GROUP','SERVICE','SHARED'] } },
    ...(channel ? { channels: { some: { chatId: channel } } } : {})
  }, include: { unit: { select: { kind: true, name: true } }, specialists: { where: { botId } }, grants,
    audiences: { select: { source: { include: { grants, unit: { select: { chats: { select: { chatId: true } } } } } } } }
  }, orderBy: [{ publicName: 'asc' }, { unitId: 'asc' }] });
  const chats = units.flatMap(u => u.audiences.flatMap(a => a.source.unit.chats.map(c => c.chatId)));
  const enrolled = new Set(actor && chats.length ? (await db.identityAccessRecord.findMany({
    where: { runtimeBindingId: actor.binding, identityId: actor.id, active: true,
      sourceKind: { in: ['MANAGED_GROUP_MEMBER','MANAGED_GROUP_ADMIN'] },
      group: { is: { runtimeBindingId: actor.binding, chatId: { in: chats }, enrollmentStatus: 'ENROLLED',
        standsAside: false, whatsAppDeparture: null } } },
    select: { group: { select: { chatId: true } } }
  })).map(r => r.group?.chatId) : []);
  return units.flatMap(u => {
    const access = u.grants[0]?.access;
    if (!activeUnit(u) || access === 'BLOCKED') return [];
    const independent = u.unit.kind === 'SERVICE' || u.unit.kind === 'SHARED';
    const audience = u.audiences.some(({ source }) => activeUnit(source) &&
      (member(source.admission, source.grants[0]?.access) || source.unit.chats.some(c => enrolled.has(c.chatId))));
    const allowed = u.admission === 'OPEN' || member(u.admission, access) || (u.admission !== 'VERIFIED' && audience);
    if (!allowed && (channel || !independent || !['ENQUIRY','REGISTER','APPROVAL'].includes(u.admission))) return [];
    return [{ key: 'contact:' + u.unitId, unitId: u.unitId, source: 'PRIVATE' as const,
      label: u.publicName ?? u.unit.name, botProfileId: u.specialists[0]?.profileId ?? u.defaultProfileId,
      admission: u.admission, access, independent, allowed, reply: u.enquiryReply }];
  });
}

// Compatibility API for listing openly callable services, without granting membership.
export async function publicContacts(db: PrismaClient, botId: string): Promise<PrivateContext[]> {
  return (await contactsFor(db, botId)).filter(c => c.admission === 'OPEN')
    .map(({ key, unitId, source, label, botProfileId }) => ({ key, unitId, source, label, botProfileId }));
}

export async function requestAdmission(db: PrismaClient, contact: Contact, identityId: string) {
  if (contact.allowed || !['REGISTER','APPROVAL'].includes(contact.admission)) return false;
  return db.$transaction(async tx => {
    const unitId = contact.unitId;
    const owner = await tx.unitAuthority.findUniqueOrThrow({ where: { unitId } });
    if (!activeUnit(owner) || owner.admission !== contact.admission) return false;
    const access = owner.admission === 'REGISTER' ? 'REGISTERED' : 'REQUESTED';
    const row = await tx.unitGrant.upsert({ where: { unitId_identityId: { unitId, identityId } },
      create: { unitId, identityId, access }, update: {} });
    if (row.access !== access) return false;
    if (contact.access !== access) await tx.auditLog.create({ data: {
      action: 'unit.request', targetJson: { unitId }, metadataJson: { identityId, access }
    } });
    return access === 'REGISTERED';
  }, { isolationLevel: 'Serializable' });
}
