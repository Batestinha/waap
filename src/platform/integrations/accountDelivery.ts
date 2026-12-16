import { randomUUID } from 'node:crypto';
import type { PrismaClient } from '@prisma/client';
import type { AccountOperation, AccountDeliveryProvider } from '../../../packages/plugin-sdk/src/account-delivery';
import type { LoadedPluginRecord } from '../pluginRuntime/manager/pluginRuntimeLoader';

export const accountContract = 'host.account-delivery.v1';
export const accessOwner = '$account-delivery';
type Purpose = AccountOperation['purpose'];
type Mode = 'inherit' | 'enabled' | 'disabled';
export interface AccountAccess { mode: Mode; grants: string[] }
export function parseAccess(value: unknown): AccountAccess {
  if (value === undefined) return { mode: 'inherit', grants: [] };
  const entry = value as Partial<AccountAccess> | null;
  if (entry && (entry.mode === 'enabled' || entry.mode === 'disabled' || entry.mode === 'inherit')
      && Array.isArray(entry.grants) && entry.grants.every(id => typeof id === 'string')) {
    return { mode: entry.mode, grants: entry.grants };
  }
  return { mode: 'disabled', grants: [] };
}

// Pass only primitive policy facts. No plugin gets request, transport, destination or credentials.
export function decision(provider: AccountDeliveryProvider, owner: string, facts: Omit<AccountOperation, 'reference'>) {
  const { purpose, locale, scopeEnabled, eligibleMember, independentEnabled, explicitGrant, denied, separate } = facts;
  const request = Object.freeze({ purpose, locale, scopeEnabled, eligibleMember, independentEnabled,
    explicitGrant, denied, separate, reference: randomUUID() });
  if (purpose !== 'readiness' && !scopeEnabled && !explicitGrant) return;
  if (request.denied || !(request.independentEnabled || request.scopeEnabled)) return;
  if (['link','resolve','registration'].includes(request.purpose)
    && !(request.scopeEnabled && request.eligibleMember || request.independentEnabled && request.explicitGrant)) return;
  const { action, template } = provider.decideAccountOperation(request) as {action:string;template?:string};
  if (['readiness','link','resolve'].includes(request.purpose)) return action === 'allow' ? { action } : undefined;
  const expected = owner + '.otp.' + request.purpose + (request.separate ? 'Explanation' : 'Code');
  if (template !== expected || action !== (request.separate ? 'separate' : 'combined')) return;
  return { action, template: expected };
}

export function accountPolicy(input: {
  db: PrismaClient; records: LoadedPluginRecord[]; owner: string; pin: string;
  accountId: string; bindingId: string; installationId: string;
  scopes(): Promise<{scopeId:string}[]>;
  eligible(identityId: string): Promise<{scopeId:string}[]>;
}) {
  const { db, owner, pin } = input;
  const providers = input.records.filter(r => r.plugin.manifest.hostContracts?.some(c => c.contract === accountContract));
  const selected = providers.length === 1 ? providers[0] : undefined;
  async function check(purpose: Purpose, identityId?: string, locale = 'en', separate = false) {
    if (!selected || !input.installationId || selected.plugin.manifest.pluginId !== owner ||
        !/^[a-f0-9]{64}$/.test(pin) || selected.verifiedDigest !== pin) return;
    const plugin = selected.plugin as unknown as AccountDeliveryProvider;
    if (typeof plugin.decideAccountOperation !== 'function') return;
    const [access, installed, denied, scopes, eligible] = await Promise.all([
      botAccess(db, input.accountId, owner),
      db.pluginInstallation.findFirst({where:{pluginId:owner, status:'INSTALLED', removedAt:null,
        installedPath:selected.packageDir, checksumSha256:pin, trustLevel:{ in:['OFFICIAL','VERIFIED'] }},select:{id:true}}),
      identityId ? db.privateChatProfile.findFirst({where:{runtimeBindingId:input.bindingId,
        identityId,botProfileId:null},select:{identityId:true}}) : null,
      input.scopes(),
      identityId && ['link','resolve','registration'].includes(purpose) ? input.eligible(identityId) : []
    ]);
    if (!installed || !access) return;
    const {mode, grants, unitId} = access;
    const independentEnabled = mode === 'enabled';
    const explicitGrant = !!identityId && grants.includes(identityId);
    const result = decision(plugin, owner, { purpose, locale, separate, independentEnabled, explicitGrant,
      denied:!!denied || mode === 'disabled', scopeEnabled:scopes.length > 0,
      eligibleMember:eligible.some(e => scopes.some(s => s.scopeId === e.scopeId)) });
    return result && { ...result, independentScope: independentEnabled && (!identityId || explicitGrant)
      ? { installationId:input.installationId, scopeId:'account-unit:'+unitId, label:'Website account access' } : undefined };
  }
  return check;
}

export async function botAccess(db: PrismaClient, accountId: string, owner: string) {
  const bot = await db.bot.findUnique({
    where: { whatsAppAccountId: accountId },
    select: { id: true, units: { where: { kind: 'ACCOUNT' }, select: { id: true }, take: 2 } }
  });
  if (!bot || bot.units.length !== 1) return;
  const unitId = bot.units[0]!.id;
  const record = await db.botPluginRecord.findUnique({
    where: { botId_unitId_pluginId_key: { botId: bot.id, unitId, pluginId: accessOwner, key: owner } }
  });
  return { unitId, ...parseAccess(record?.value) };
}
