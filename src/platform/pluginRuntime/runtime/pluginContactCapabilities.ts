import { z } from 'zod';
import { crewRoleOf, readCrews } from '../../governance/crews/crewRegistry';
import type { PrismaClient } from '@prisma/client';
import type { PluginContactCapabilities, PluginContactSnapshot } from '../../../../packages/plugin-sdk/src/contacts';
import type { PluginManifest } from '../manifest';
import type { PluginScopeResolver } from './pluginScopeResolver';
import type { PluginActionExecutor } from './pluginActionExecutor';
import type { StableIdentityAddressResolution } from '../../identity/identityAddressService';
import type { TransportAdapter } from '../../transport/transportTypes';
import { usableUnitWhere } from '../../governance/units/sharedProfiles';

// Hook jobs and operator calls use the same account transport and mutation queue.
const writes = new WeakMap<object, Promise<unknown>>();
async function serialized<T>(account: object, run: () => Promise<T>): Promise<T> {
  const previous = writes.get(account) ?? Promise.resolve();
  const next = previous.catch(() => {}).then(run);
  writes.set(account, next);
  try { return await next; }
  finally { if (writes.get(account) === next) writes.delete(account); }
}

export interface ContactHost {
  db: Pick<PrismaClient, 'botProfile' | 'auditLog'> & Partial<Pick<PrismaClient, 'unit'>>;
  crewDb?: PrismaClient;
  bindingId?: string;
  sourceEnabled?: (pluginId: string, accountId: string, bindingId: string, scopeId: string, requiredConfig: Record<string, string | boolean>) => Promise<boolean>;
  accountId: string;
  manifest: PluginManifest;
  scopes: Pick<PluginScopeResolver, 'resolveGroupScopes' | 'resolveEffectiveScopeIds'> & Partial<Pick<PluginScopeResolver, 'scopesAreUnits'>>;
  enabledFor(scopeId: string): Promise<boolean>;
  resolve(wid: string): Promise<StableIdentityAddressResolution>;
  /** The identity service's ranked addresses for passive contact metadata (IdentityAddressService.contactLookupAddresses). */
  contactLookupAddresses(identity: StableIdentityAddressResolution): string[];
  transport: Pick<TransportAdapter, 'getKnownContacts' | 'getGroupParticipants' | 'getCurrentBotWid'>;
  actions: Pick<PluginActionExecutor, 'execute'>;
}

export type NativeCrewContactHost = Pick<ContactHost, 'crewDb' | 'bindingId' | 'accountId' | 'manifest' | 'transport' | 'resolve' | 'contactLookupAddresses' | 'actions' | 'sourceEnabled'>;

async function inspectNative(input: NativeCrewContactHost, wids: string[]): Promise<PluginContactSnapshot[]> {
  if (wids.length > 512) throw new Error('Contact inspection accepts at most 512 identities.');
  if (!wids.length) return [];
  const [contacts, identities] = await Promise.all([
    input.transport.getKnownContacts(), Promise.all([...new Set(wids)].map(input.resolve))
  ]);
  const byWid = new Map(contacts.map(contact => [contact.wid, contact]));
  return identities.map(identity => {
    const contact = input.contactLookupAddresses(identity).map(wid => byWid.get(wid)).find(contact => contact?.displayName?.trim());
    const name = contact?.displayName?.trim(), firstName = contact?.firstName?.trim();
    return { identityId: identity.identityId, wid: identity.addressBookWid, ...(name ? { contactName: name } : {}),
      ...(firstName ? { firstName } : {}) };
  });
}

const contactProjection = z.object({
  kind: z.literal('saved-contact'), wid: z.string().min(1).max(200), name: z.string().trim().min(1).max(255),
  audience: z.enum(['participants', 'crew']).default('participants'),
  requiredConfig: z.record(z.string().regex(/^[A-Za-z][A-Za-z0-9_]{0,80}$/), z.union([z.string().max(100), z.boolean()])).default({})
});

/** A whole-crew native write requires current publisher opt-in and its verified WhatsApp contact. */
export async function receiveCrewContact(input: NativeCrewContactHost, itemId: string, revision: number, authorizeLocal?: () => Promise<void>) {
  return serialized(input.transport, async () => {
    await authorizeLocal?.();
    if (!input.crewDb || !input.bindingId || !input.manifest.crewCollection || !input.manifest.dangerousActions.includes('contact.saveToAddressBook')) return 'preserved' as const;
    const db = input.crewDb;
    const members = await readCrews(db);
    const membership = crewRoleOf(members, input.bindingId!);
    if (!membership) return 'preserved' as const;
    const item = await db.pluginCrewItem.findFirst({ where: { id: itemId, crewId: membership.crew.id, pluginId: input.manifest.pluginId, revision, deleted: false } });
    if (!item || crewRoleOf(members, item.sourceBindingId)?.crew.id !== membership.crew.id) return 'preserved' as const;
    const data = contactProjection.parse(item.value);
    if (!authorizeLocal && (data.audience !== 'crew' || !Object.keys(data.requiredConfig).length)) return 'preserved' as const;
    const source = await db.runtimeBinding.findUniqueOrThrow({ where: { id: item.sourceBindingId }, select: { whatsAppAccountId: true } });
    const confirmed = await db.whatsAppAccountContact.findFirst({ where: { whatsAppAccountId: source.whatsAppAccountId, wid: data.wid, active: true, displayName: data.name }, select: { id: true } });
    if (!confirmed) return 'retry' as const;
    const sourceEnabled = () => input.sourceEnabled?.(input.manifest.pluginId, source.whatsAppAccountId, item.sourceBindingId, item.sourceScopeId, data.requiredConfig);
    if (!await sourceEnabled()) return 'retry' as const;
    const [current] = await inspectNative(input, [data.wid]);
    if (!current) return 'retry' as const;
    const self = await input.transport.getCurrentBotWid();
    if (!self) return 'retry' as const;
    if ((await input.resolve(self)).identityId === current.identityId) return 'preserved' as const;
    const key = { whatsAppAccountId: input.accountId, key: 'contacts.crewApplied/' + item.id };
    const where = { whatsAppAccountId_key: key };
    const previous = await db.runtimeSetting.findUnique({ where, select: { valueJson: true } });
    const appliedName = typeof previous?.valueJson === 'string' ? previous.valueJson : null;
    if (current.contactName === data.name) return appliedName === data.name ? 'confirmed' as const : 'preserved' as const;
    if (current.contactName && current.contactName !== appliedName) return 'preserved' as const;
    const latest = await readCrews(db);
    if (crewRoleOf(latest, input.bindingId!)?.crew.id !== membership.crew.id
      || crewRoleOf(latest, item.sourceBindingId)?.crew.id !== membership.crew.id || !await sourceEnabled()) return 'retry' as const;
    await authorizeLocal?.();
    if (!await db.pluginCrewItem.count({ where: { id: item.id, revision, deleted: false } })) return 'retry' as const;
    await input.actions.execute({ pluginId: input.manifest.pluginId, manifest: input.manifest, scopeId: item.sourceScopeId,
      action: { type: 'contact.saveToAddressBook', wid: current.wid, contactName: data.name, reason: 'Shared contact from a crew member', abortBatchOnFailure: true } });
    if ((await inspectNative(input, [data.wid]))[0]?.contactName !== data.name) return 'retry' as const;
    await db.runtimeSetting.upsert({ where, create: { ...key, valueJson: data.name }, update: { valueJson: data.name } });
    return 'confirmed' as const;
  });
}

export function createPluginContactCapabilities(input: ContactHost): PluginContactCapabilities {
  const authorize = async (scopeId: string) => {
    if (!input.manifest.dangerousActions.includes('contact.saveToAddressBook')) {
      throw new Error('Plugin has not declared contact.saveToAddressBook.');
    }
    // Bot Profiles v2: the scope is a unit, whichever bot set it up (as operator capabilities read it).
    const scope = input.db.unit && await input.scopes.scopesAreUnits?.()
      ? await input.db.unit.findFirst({ where: { id: scopeId, ...usableUnitWhere(input.accountId) }, select: { id: true } })
      : await input.db.botProfile.findFirst({ where: { id: scopeId, whatsAppAccountId: input.accountId }, select: { id: true } });
    if (!scope || !await input.enabledFor(scopeId)) throw new Error('Contact scope is unavailable or disabled.');
  };
  const inspect = async (scopeId: string, wids: string[]) => {
    await authorize(scopeId);
    return inspectNative(input, wids);
  };
  return {
    inspect,
    ...(input.crewDb && input.bindingId && input.manifest.crewCollection ? {
      async savedPage(scopeId: string, after?: string) {
        await authorize(scopeId);
        const rows = await input.crewDb!.whatsAppAccountContact.findMany({ where: { whatsAppAccountId: input.accountId, active: true,
          ...(after ? { id: { gt: after } } : {}), displayName: { not: null } }, orderBy: { id: 'asc' }, take: 100,
          select: { id: true, wid: true, displayName: true } });
        return rows.map(row => ({ id: row.id, wid: row.wid, name: row.displayName! }));
      },
      async receiveShared(scopeId: string, itemId: string, revision: number) {
        return receiveCrewContact(input, itemId, revision, () => authorize(scopeId));
      }
    } : {}),
    async readSaveReceipts(scopeId) {
      await authorize(scopeId);
      const origin = input.bindingId ? [
        { OR: [{ scopeId }, { metadataJson: { path: ['unitId'], equals: scopeId } }] },
        { OR: [{ group: { runtimeBindingId: input.bindingId } }, { metadataJson: { path: ['contactAccountId'], equals: input.accountId } }] }
      ] : [];
      return input.db.auditLog.findMany({ where: { ...(!input.bindingId ? { scopeId } : {}), action: 'plugin.action.executed',
        AND: [...origin, { targetJson: { path: ['pluginId'], equals: input.manifest.pluginId } },
          { targetJson: { path: ['actionType'], equals: 'contact.saveToAddressBook' } }] },
        orderBy: [{ createdAt: 'desc' }, { id: 'desc' }], select: { id: true, groupId: true, targetJson: true } });
    },
    async save(request) {
      return serialized(input.transport, async () => {
        await authorize(request.scopeId);
        const name = request.contactName.trim();
        if (!name) throw new Error('A contact name is required.');
        let group;
        for (const candidate of await input.scopes.resolveGroupScopes(request.groupWid)) {
          if ((await input.scopes.resolveEffectiveScopeIds(candidate.scopeId)).includes(request.scopeId)) {
            group = candidate; break;
          }
        }
        if (!group) throw new Error('Contact writes require a covered group.');
        const identity = await input.resolve(request.wid);
        const botWid = await input.transport.getCurrentBotWid();
        if (botWid && (await input.resolve(botWid)).identityId === identity.identityId) {
          throw new Error('The account cannot save itself through a plugin.');
        }
        const participants = await input.transport.getGroupParticipants(request.groupWid);
        const members = await Promise.all(participants.map(member => input.resolve(member.wid)));
        if (!members.some(member => member.identityId === identity.identityId)) {
          throw new Error('Contact recipient is no longer a member of the covered group.');
        }
        const snapshot = (await inspect(request.scopeId, [identity.addressBookWid]))[0];
        const current = snapshot?.contactName ?? null;
        if (current === name) return { status: 'unchanged', contactName: name };
        if (current !== request.expectedName || request.expectedFirstName !== undefined && snapshot?.firstName !== request.expectedFirstName) {
          return { status: 'precondition-failed', ...(current ? { contactName: current } : {}) };
        }
        await input.actions.execute({ pluginId: input.manifest.pluginId, manifest: input.manifest,
          scopeId: request.scopeId, groupId: group.groupId, groupWid: group.groupWid, managementMode: group.managementMode,
          action: { type: 'contact.saveToAddressBook', wid: identity.addressBookWid, contactName: name,
            sourceGroupWid: request.groupWid, reason: request.reason, abortBatchOnFailure: true } });
        const saved = (await inspect(request.scopeId, [identity.addressBookWid]))[0]?.contactName;
        if (saved !== name) throw new Error('Contact save was not confirmed by address-book readback.');
        return { status: 'saved', contactName: name };
      });
    }
  };
}
