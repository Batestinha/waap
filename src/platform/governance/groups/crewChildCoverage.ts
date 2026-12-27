import type { Prisma } from '@prisma/client';
import { activeUnit, serving } from '../units/authority';
import { ownGroupUnitId } from '../units/unitMembership';
import type { TopologyCoverageProvider } from './topologyCoverage';

export interface ChildCoverageRequest {
  groupId: string;
  rootChatId: string;
}

// The creator knows the child. Only the community's manager can ask its Governor.
// No synthetic GroupRegistry row or WhatsApp membership for the other bot.
export async function crewChildCandidate(db: Prisma.TransactionClient, request: ChildCoverageRequest) {
  const child = await db.groupRegistry.findFirst({
    where: { id: request.groupId, enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
      communityMetadata: { linkedParentChatId: request.rootChatId, metadataSource: 'whatsmeow.GetGroupInfo' } },
    select: { id: true, chatId: true, runtimeBindingId: true, displayName: true, enrollmentStatus: true, managementMode: true,
      communityMetadata: { select: { isCommunity: true, isCommunityAnnounce: true } } }
  });
  if (!child || child.communityMetadata?.isCommunity || child.chatId === request.rootChatId) return;
  const current = await db.unitChat.findUnique({ where: { chatId: child.chatId },
    select: { unitId: true, origin: true, unit: { select: { kind: true, authority: { select: { unitId: true } } } } } });
  // New registry entries start without a UnitChat. If a link already exists, only
  // the legacy unassigned single-group unit may be replaced by the Governor.
  if (current && (current.origin !== 'DIRECT' || current.unitId !== ownGroupUnitId(child.chatId)
    || current.unit.kind !== 'GROUP' || current.unit.authority)) return;
  const root = await db.unitChat.findUnique({ where: { chatId: request.rootChatId },
    select: { origin: true, unit: { select: { id: true, kind: true, rootChatId: true, name: true } } } });
  if (root?.origin !== 'ROOT' || root.unit.kind !== 'COMMUNITY' || root.unit.rootChatId !== request.rootChatId) return;
  const pool = await serving(db, root.unit.id);
  if (!pool?.owner.crewId || !activeUnit(pool.owner) || !pool.members.some(m => m.bindingId === child.runtimeBindingId)) return;
  const managers = await db.groupRegistry.findMany({
    where: { chatId: request.rootChatId, enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
      managementMode: 'MANAGE', topologyCoverageGrants: { some: { enabled: true } },
      OR: pool.members.flatMap(m => m.bindingId ? [{ runtimeBindingId: m.bindingId,
        coverage: { some: { botProfileId: m.profileId } } }] : []) },
    select: { id: true, runtimeBindingId: true, chatId: true, displayName: true, managementMode: true }
  });
  const manager = managers[0];
  if (!manager || managers.length !== 1) return;
  return { manager, child, unit: root.unit, revision: pool.owner.revision };
}

export async function decideCrewChild(db: Prisma.TransactionClient, request: ChildCoverageRequest,
  bindingId: string, provider: TopologyCoverageProvider) {
  const candidate = await crewChildCandidate(db, request);
  if (!candidate || candidate.manager.runtimeBindingId !== bindingId) return;
  const { child, manager, unit } = candidate;
  // A v2 community is the member collection. Its shared bot profile is neither
  // an account-owned collection nor the id of the unit.
  const decision = await provider.decide({
    trigger: 'child-registered', dryRun: false,
    root: { ...manager, attachedUnits: [{ id: unit.id, name: unit.name, kind: unit.kind, memberCollection: true }] },
    child: { ...child, isCommunityAnnounce: child.communityMetadata?.isCommunityAnnounce }
  });
  if (decision.kind === 'denied') throw new Error(decision.reason);
  if (decision.kind !== 'decided' || !decision.decision.enroll || !decision.decision.unitIds.includes(unit.id)) return;
  return { ...candidate, pluginId: decision.pluginId };
}
