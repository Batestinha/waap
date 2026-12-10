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

export function createPluginContactCapabilities(input: {
  db: Pick<PrismaClient, 'botProfile' | 'auditLog'> & Partial<Pick<PrismaClient, 'unit'>>;
  accountId: string;
  manifest: PluginManifest;
  scopes: Pick<PluginScopeResolver, 'resolveGroupScopes' | 'resolveEffectiveScopeIds'> & Partial<Pick<PluginScopeResolver, 'scopesAreUnits'>>;
  enabledFor(scopeId: string): Promise<boolean>;
  resolve(wid: string): Promise<StableIdentityAddressResolution>;
  /** The identity service's ranked addresses for passive contact metadata (IdentityAddressService.contactLookupAddresses). */
  contactLookupAddresses(identity: StableIdentityAddressResolution): string[];
  transport: Pick<TransportAdapter, 'getKnownContacts' | 'getGroupParticipants' | 'getCurrentBotWid'>;
  actions: Pick<PluginActionExecutor, 'execute'>;
}): PluginContactCapabilities {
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
  const inspect = async (scopeId: string, wids: string[]): Promise<PluginContactSnapshot[]> => {
    await authorize(scopeId);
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
  };
  return {
    inspect,
    async readSaveReceipts(scopeId) {
      await authorize(scopeId);
      return input.db.auditLog.findMany({ where: { scopeId, action: 'plugin.action.executed',
        AND: [{ targetJson: { path: ['pluginId'], equals: input.manifest.pluginId } },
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
