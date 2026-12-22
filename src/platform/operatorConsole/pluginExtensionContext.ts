import { z } from 'zod';
import { identityAtAddress } from '../identity/identityAddressService';
import { UnitResolver } from '../governance/units/unitResolver';
import { consoleExtensionId } from '../../../packages/plugin-sdk/src/console-extensions';
import { consoleExtensions } from '../pluginRuntime/manager/pluginOperatorConsoleMetadata';
import type { PrismaClient } from '@prisma/client';
import type { ConsoleExtensionContext, ConsoleExtensionTarget } from '../../../packages/plugin-sdk/src/console-extensions';
import { chatToolContexts } from './chatSurfaceDiscovery';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';

type Runtime = { runtimeBindingId: string; whatsAppAccountId: string };
type Db = Pick<PrismaClient, 'pluginInstallation' | 'groupRegistry' | 'unitChat' | 'whatsAppAccountContact' | 'waChat' | 'waIdentity' | 'identityAccessRecord'>;

function deny(message: string): never { throw Object.assign(new Error(message), { statusCode: 403 }); }

async function declaredExtension(db: Db, pluginId: string, toolId: string, target: unknown, profileId: string,
  enabled: (profileId: string) => Promise<boolean>) {
  const installation = await db.pluginInstallation.findFirst({ where: { pluginId, status: 'INSTALLED' },
    orderBy: { installedAt: 'desc' }, select: { packageManifestJson: true } });
  const result = pluginPackageManifestSchema.safeParse(installation?.packageManifestJson);
  if (!result.success || result.data.pluginId !== pluginId) deny('Tool package unavailable.');
  const metadata = result.data.operatorConsole;
  const tool = consoleExtensions(metadata).find(row => row.id === toolId && row.targets.includes(target as ConsoleExtensionTarget)
    && !(row.targets.length === 1 && row.targets[0] === 'installation' && metadata.extensions));
  if (!tool || !await enabled(profileId)) deny('This extension is unavailable for the selected target.');
  return { metadata, tool };
}

/** Only an enrolled serving bot's effective profile can open a group extension's unit data. */
export async function profileExtensionChats(db: Pick<Db, 'groupRegistry' | 'unitChat'>, runtimeBindingId: string, profileId: string,
  filter: { chatId?: string; query?: string } = {}) {
  const match = { contains: filter.query ?? '', mode: 'insensitive' as const };
  const rows = await db.groupRegistry.findMany({ where: { runtimeBindingId, enrollmentStatus: 'ENROLLED', standsAside: false, whatsAppDeparture: null,
    ...(filter.chatId ? { chatId: filter.chatId } : filter.query ? { OR: [{ chatId: match }, { displayName: match }] } : {}),
    chatProfiles: { some: { botProfileId: profileId } } }, select: { chatId: true, displayName: true,
    communityMetadata: { select: { isCommunity: true } }, chatProfiles: { orderBy: [{ directlyAttached: 'desc' }, { id: 'asc' }],
      take: 1, select: { botProfileId: true } } }, orderBy: [{ displayName: 'asc' }, { chatId: 'asc' }] });
  const serving = rows.filter(row => row.chatProfiles[0]?.botProfileId === profileId);
  if (!serving.length) return [];
  const units = await db.unitChat.findMany({ where: { chatId: { in: serving.map(row => row.chatId) } }, select: { chatId: true, unitId: true } });
  const domains = new Map(units.map(unit => [unit.chatId, unit.unitId]));
  return serving.flatMap(row => {
    const domainId = domains.get(row.chatId);
    return domainId ? [{ chatId: row.chatId, name: row.displayName || row.chatId, domainId,
      kind: row.communityMetadata?.isCommunity ? 'community' as const : 'group' as const }] : [];
  });
}

export async function pluginExtensionTargets(db: Db, runtime: Runtime, pluginId: string, toolId: string, profileId: string,
  target: ConsoleExtensionTarget, query: string, enabled: (profileId: string) => Promise<boolean>) {
  await declaredExtension(db, pluginId, toolId, target, profileId, enabled);
  if (target === 'account' || target === 'profile' || target === 'installation') {
    const id = target === 'account' ? runtime.whatsAppAccountId : target === 'profile' ? profileId : 'installation';
    return [{ id, label: id }];
  }
  if (target !== 'person') return (await profileExtensionChats(db, runtime.runtimeBindingId, profileId, { query }))
    .filter(row => row.kind === target).slice(0, 100).map(row => ({ id: row.chatId, label: row.name }));
  const match = { contains: query, mode: 'insensitive' as const };
  const names = { OR: [{ wid: match }, { displayName: match }] };
  const [chats, contacts, access] = await Promise.all([
    db.waChat.findMany({ where: { runtimeBindingId: runtime.runtimeBindingId, context: 'PRIVATE', OR: [{ chatId: match }, { displayName: match }] },
      select: { chatId: true, displayName: true }, orderBy: [{ lastMessageAt: 'desc' }, { chatId: 'asc' }], take: 100 }),
    db.whatsAppAccountContact.findMany({ where: { whatsAppAccountId: runtime.whatsAppAccountId, active: true, ...names },
      select: { wid: true, displayName: true }, orderBy: { wid: 'asc' }, take: 100 }),
    db.waIdentity.findMany({ where: { ...names, accessRecords: { some: { runtimeBindingId: runtime.runtimeBindingId, active: true } } },
      select: { wid: true, displayName: true }, orderBy: { wid: 'asc' }, take: 100 })
  ]);
  const people = new Map<string, string>();
  for (const row of chats) people.set(row.chatId, row.displayName || row.chatId);
  for (const row of [...access, ...contacts]) people.set(row.wid, row.displayName || people.get(row.wid) || row.wid);
  return [...people].map(([id, label]) => ({ id, label })).sort((a,b) => a.label.localeCompare(b.label)).slice(0, 100);
}

/** Bind a tool invocation to the installed package, its own panel endpoint, and the actual account and target. */
export async function resolvePluginExtensionInvocation(db: PrismaClient, runtime: Runtime, pluginId: string, operation: string,
  fields: Record<string, unknown>, enabled: (profileId: string) => Promise<boolean>) {
  const { consoleExtension, consoleTool, target, targetId, contextKey, memberWid, ...payload } = fields;
  if (consoleExtension !== undefined && consoleTool !== undefined && consoleExtension !== consoleTool) deny('Conflicting console extension.');
  const toolId = consoleExtension ?? consoleTool;
  const profileId = payload.profileId;
  if (typeof toolId !== 'string' || typeof targetId !== 'string' || !targetId || typeof profileId !== 'string') deny('Incomplete extension target.');
  const { metadata, tool } = await declaredExtension(db, pluginId, toolId, target, profileId, enabled);
  const prefix = `/api/v1/plugins/${pluginId}/:unitId/operations/${operation}`;
  if (!metadata.panels.some(panel => tool.panelIds.includes(panel.id) && Object.values(panel.builderEndpoints).some(url => url.split('?')[0] === prefix))) deny('Operation unavailable in this extension.');
  let domainId = targetId;
  let unitId: string | undefined;
  let identityId: string | undefined;
  if (target === 'group' || target === 'community') {
    const [chat] = await chatToolContexts(db, runtime, targetId);
    if (!chat || chat.target !== target || chat.profileId !== profileId) deny('The chat is outside this profile or has no unit.');
    unitId = domainId = chat.domainId;
    if (memberWid !== undefined) {
      if (typeof memberWid !== 'string' || !/^\d{5,24}@(lid|c\.us|s\.whatsapp\.net)$/.test(memberWid)
        || !metadata.chatPanels?.some(slot => slot.placement === 'member' && consoleExtensionId(slot) === toolId && slot.targets.includes(target)))
        deny('Invalid member context.');
      const person = (await chatToolContexts(db, runtime, memberWid)).find(row => row.domainId === domainId && row.profileId === profileId);
      if (!person?.identityId) deny('This person is outside the selected community or profile.');
      identityId = person.identityId;
    }
  } else if (target === 'person') {
    const known = await db.waChat.findUnique({ where: { runtimeBindingId_chatId: { runtimeBindingId: runtime.runtimeBindingId, chatId: targetId } }, select: { context: true } });
    const contact = known?.context === 'PRIVATE' || await db.whatsAppAccountContact.findFirst({ where: { whatsAppAccountId: runtime.whatsAppAccountId, wid: targetId, active: true }, select: { id: true } })
      || await db.identityAccessRecord.findFirst({ where: { runtimeBindingId: runtime.runtimeBindingId, active: true, identity: identityAtAddress(targetId) }, select: { id: true } });
    if (!contact) deny('This person is outside the account directory.');
    const contexts = (await chatToolContexts(db, runtime, targetId)).filter(context => context.profileId === profileId);
    const match = contextKey === undefined && contexts.length === 1 ? contexts[0]
      : contexts.find(context => context.key === contextKey);
    if (!match) deny('Choose a current community or profile context for this person.');
    unitId = domainId = match.domainId;
    identityId = match.identityId;
  } else if (target === 'account' && targetId !== runtime.whatsAppAccountId || target === 'profile' && targetId !== profileId ||
      target === 'installation' && targetId !== 'installation') deny('Target does not match the selected context.');
  if (target === 'profile' || target === 'account') {
    const units = new Set((await profileExtensionChats(db, runtime.runtimeBindingId, profileId)).map(row => row.domainId));
    const requested = payload.unitId;
    if (typeof requested === 'string' && requested !== '_target') {
      if (!units.has(requested)) deny('Choose a unit served by this profile.');
      unitId = requested;
    } else if (units.size === 1) {
      unitId = units.values().next().value;
    }
    if (unitId) domainId = unitId;
  }
  const toolContext: ConsoleExtensionContext = { target: target as ConsoleExtensionTarget, targetId, profileId, domainId, unitId, ...(typeof memberWid === 'string' && identityId && target !== 'person' ? { memberWid } : {}), ...(identityId ? { identityId } : {}) };
  // The target may be a profile or an installation without any data unit.
  const { unitId: _path, profileId: _profile, ...operationFields } = payload;
  const panelState = metadata.panels.some(panel => tool.panelIds.includes(panel.id)
    && panel.builderId === 'generic.console-view.v1' && panel.stateOperation === operation);
  return { payload: { ...operationFields, ...(unitId ? { unitId } : {}) }, toolContext, panelState };
}

/** A profile can have zero or several data units. Some extensions are still usable then.
 * Recognize only the plugin schema's single missing unit field, never an authorization or other input error. */
export function missingExtensionUnit(error: unknown): boolean {
  return z.object({ name: z.literal('ZodError'), issues: z.tuple([z.object({
    code: z.literal('invalid_type'), expected: z.literal('string'), received: z.literal('undefined'),
    path: z.tuple([z.literal('unitId')])
  })]) }).safeParse(error).success;
}

export async function settingsUnit(db: PrismaClient, runtimeBindingId: string, profileId: string) {
  const owner = await db.unitProfile.findUnique({ where: { profileId }, select: { unitId: true, retired: true } });
  if (!owner || owner.retired || await new UnitResolver(db, runtimeBindingId).profileForUnit(owner.unitId) !== profileId) return null;
  return owner.unitId;
}

/** A settings panel has a profile selector but no extension target. Resolve
 * the owning unit on the server and keep the selector out of strict plugin payloads. */
export async function resolveSettingsPanel(db: PrismaClient, runtimeBindingId: string, fields: Record<string, unknown>) {
  const { profileId, ...payload } = fields;
  if (typeof profileId !== 'string' || !profileId) deny('Select a Bot Profile.');
  const unitId = await settingsUnit(db, runtimeBindingId, profileId);
  if (!unitId) deny('This bot does not serve the selected profile.');
  return { unitId, profileId, payload: { ...payload, unitId } };
}
