import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { operatorChatIdSchema } from './whatsappOperations';
import { IdentityAddressService } from '../identity/identityAddressService';
import { PrivateContextResolver } from '../governance/units/privateContextResolver';
import { UnitResolver } from '../governance/units/unitResolver';
import { usableProfileWhere } from '../governance/units/sharedProfiles';
import { isPackageCompatibleWithCore, pluginPackageManifestSchema, type PluginPackageManifest } from '../pluginRuntime/manager/pluginPackageManifest';
import type { ConsoleToolContext } from '../../../packages/plugin-sdk/src/operator-console-tools';

export const chatSurfaceTarget = z.object({
  runtimeBindingId: z.string().trim().min(1).max(200),
  chatId: operatorChatIdSchema.max(200)
}).strict();

const reference = z.string().min(1).max(200);
export const chatSurfaceDetailQuery = chatSurfaceTarget.extend({ pluginId: reference, sectionId: reference, contextKey: reference, messageId: reference.optional() });
export const chatSurfaceDraftTarget = chatSurfaceTarget.extend({ pluginId: reference, toolId: reference, contextKey: reference });
export const chatSurfaceDraftRequest = chatSurfaceDraftTarget.extend({
  input: z.record(z.string().max(80), z.string().max(8000)).refine(input => Object.keys(input).length <= 16)
});

type Runtime = { runtimeBindingId: string; whatsAppAccountId: string };
export type SurfaceContext = ConsoleToolContext & {
  target: 'community' | 'group' | 'person';
  key: string;
  label: string;
  chatLabel?: string;
  parentChatId?: string;
  identityId?: string;
};

export async function chatToolContexts(db: PrismaClient, runtime: Runtime, chatId: string): Promise<SurfaceContext[]> {
  const { runtimeBindingId } = runtime;
  const units = new UnitResolver(db, runtimeBindingId);
  if (chatId.endsWith('@g.us')) {
    const [group, row, retired] = await Promise.all([
      db.groupRegistry.findUnique({ where: { runtimeBindingId_chatId: { runtimeBindingId, chatId } },
        select: { enrollmentStatus: true, standsAside: true, displayName: true, whatsAppDeparture: true,
          chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }], take: 1, select: { botProfileId: true } },
          capabilitySnapshots: { orderBy: { checkedAt: 'desc' }, take: 1, select: { botIsMember: true } } } }),
      db.unitChat.findUnique({ where: { chatId }, select: { unitId: true, unit: { select: { rootChatId: true, name: true, kind: true } } } }),
      db.dismantledChat.findUnique({ where: { chatId }, select: { chatId: true } })
    ]);
    if (!group || group.enrollmentStatus !== 'ENROLLED' || group.standsAside || group.whatsAppDeparture ||
      group.capabilitySnapshots[0]?.botIsMember === false || !row || retired || row.unit.kind === 'ACCOUNT') return [];
    const profileId = group.chatProfiles[0]?.botProfileId;
    if (!profileId) return [];
    return [{ key: profileId, profileId, target: row.unit.rootChatId === chatId && row.unit.kind === 'COMMUNITY' ? 'community' : 'group',
      ...(row.unit.kind === 'COMMUNITY' && row.unit.rootChatId && row.unit.rootChatId !== chatId ? { parentChatId: row.unit.rootChatId } : {}),
      targetId: chatId, domainId: row.unitId, label: row.unit.name, chatLabel: group.displayName }];
  }
  const identity = await new IdentityAddressService(db).findByWid(chatId);
  if (!identity) return [];
  const privateContexts = await new PrivateContextResolver(db, runtimeBindingId, units).contextsFor(identity.id);
  return privateContexts.map(context => ({
    target: 'person', targetId: chatId, key: context.key, label: context.label, identityId: identity.id,
    profileId: context.botProfileId, domainId: context.source === 'PRIVATE' ? context.botProfileId : context.unitId
  }));
}

export async function enabledByProfile(db: PrismaClient, runtime: Runtime, profileIds: string[]): Promise<Map<string, Set<string>>> {
  const lineage = new Map<string, string[]>();
  const parents = new Map<string, string | null>();
  for (const profileId of profileIds) {
    const ids: string[] = [];
    let id: string | null = profileId;
    while (id && !ids.includes(id)) {
      if (!parents.has(id)) {
        const profile: { parentProfileId: string | null } | null = await db.botProfile.findFirst({
          where: { id, ...usableProfileWhere(runtime.whatsAppAccountId) }, select: { parentProfileId: true }
        });
        if (!profile) break;
        parents.set(id, profile.parentProfileId);
      }
      ids.push(id);
      id = parents.get(id) ?? null;
    }
    if (!id) lineage.set(profileId, ids);
  }
  const all = [...new Set([...lineage.values()].flat())];
  const instances = all.length ? await db.pluginInstance.findMany({
    where: { enabled: true, botProfileId: { in: all } }, select: { pluginId: true, botProfileId: true }
  }) : [];
  return new Map([...lineage].map(([profileId, ids]) => [profileId, new Set(instances.filter(row => ids.includes(row.botProfileId)).map(row => row.pluginId))]));
}

export async function discoverChatSurfaces(db: PrismaClient, runtime: Runtime, chatId: string, onlyPlugin?: string) {
  const applicable = await chatToolContexts(db, runtime, chatId);
  const enabled = await enabledByProfile(db, runtime, [...new Set(applicable.map(context => context.profileId))]);
  const ids = [...new Set([...enabled.values()].flatMap(set => [...set]))].filter(id => !onlyPlugin || id === onlyPlugin);
  const installations = ids.length ? await db.pluginInstallation.findMany({
    where: { pluginId: { in: ids }, status: { in: ['INSTALLED', 'REMOVING'] } },
    orderBy: [{ pluginId: 'asc' }, { installedAt: 'desc' }],
    select: { pluginId: true, status: true, trustLevel: true, packageManifestJson: true }
  }) : [];
  const removing = new Set(installations.filter(row => row.status === 'REMOVING').map(row => row.pluginId));
  const plugins: Array<{ manifest: PluginPackageManifest; contexts: SurfaceContext[]; preferred?: SurfaceContext }> = [];
  const seen = new Set<string>();
  const identityId = applicable[0]?.identityId;
  const choices = identityId && ids.length ? await db.privateContextChoice.findMany({
    where: { runtimeBindingId: runtime.runtimeBindingId, identityId, pluginId: { in: ids }, expiresAt: { gt: new Date() } },
    select: { pluginId: true, botProfileId: true, unitId: true }
  }) : [];
  for (const row of installations) {
    if (removing.has(row.pluginId) || seen.has(row.pluginId)) continue;
    seen.add(row.pluginId);
    const parsed = pluginPackageManifestSchema.safeParse(row.packageManifestJson);
    if (!parsed.success || parsed.data.pluginId !== row.pluginId || !isPackageCompatibleWithCore(parsed.data)
      || !['VERIFIED', 'OFFICIAL'].includes(row.trustLevel)) continue;
    const available = applicable.filter(context => enabled.get(context.profileId)?.has(row.pluginId));
    if (!available.length) continue;
    const previous = choices.find(choice => choice.pluginId === row.pluginId);
    const preferred = available.length === 1 ? available[0] : previous && available.find(context =>
      context.profileId === previous.botProfileId && (previous.unitId ? context.domainId === previous.unitId : context.key.startsWith('PRIVATE:')));
    plugins.push({ manifest: parsed.data, contexts: available, ...(preferred ? { preferred } : {}) });
  }
  return { contexts: applicable, plugins };
}

export function validateChatDraftInput(
  fields: NonNullable<PluginPackageManifest['operatorConsole']['chatComposer']>[number]['fields'],
  supplied: Record<string, string>
): Record<string, string> {
  const validation = Object.fromEntries(Object.entries(fields).map(([name, field]) => {
    const accepted = field.type === 'enum'
      ? z.string().refine(value => field.enum.some(option => option.value === value), 'Choose a listed option')
      : z.string().trim().min(1).max(field.max ?? 1000);
    return [name, field.required ? accepted : z.preprocess(value => value === '' ? undefined : value, accepted.optional())];
  }));
  const parsed = z.object(validation).strict().parse(supplied);
  // Plugin operations receive a string record. Explicit blank optional fields
  // parse as undefined and must be omitted before a plugin validates that record.
  return Object.fromEntries(Object.entries(parsed).filter((entry): entry is [string, string] => entry[1] !== undefined));
}
