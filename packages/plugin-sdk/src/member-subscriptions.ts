import { z } from 'zod';
import type { PluginServiceCallContext, PluginServiceDeclaration, PluginServiceRegistration } from './services';

const key = z.string().regex(/^[a-z][a-z0-9-]{0,63}$/);
const labelKey = z.string().min(1).max(220);
const common = z.object({
  id: key, labelKey, serviceId: z.string().min(1), binding: z.enum(['current', 'community'])
});
export const memberSubscriptionSchema = z.discriminatedUnion('kind', [
  common.extend({ kind: z.literal('internal'), choices: z.array(z.object({ id: key, labelKey }).strict()).min(2).max(12),
    booleanSetting: z.string().regex(/^[a-zA-Z][a-zA-Z0-9]*$/).optional() }).strict(),
  common.extend({ kind: z.literal('external') }).strict()
]);
export type MemberSubscription = z.infer<typeof memberSubscriptionSchema>;
export const memberSubscriptionState = z.object({
  choice: z.string().min(1).max(64).nullable(),
  manageUrl: z.string().url().max(2048).refine(value => {
    const u = new URL(value);
    return u.protocol === 'https:' && !u.username && !u.password && !u.search && !u.hash;
  }).optional()
}).strict().nullable();
export type MemberSubscriptionState = z.infer<typeof memberSubscriptionState>;
export const memberSubscriptionChoice = z.object({ choice: key }).strict();

export function memberSubscriptionService(offer: MemberSubscription): PluginServiceDeclaration {
  return { serviceId: offer.serviceId, methods: offer.kind === 'internal'
    ? [{ name: 'read', access: 'read' }, { name: 'set', access: 'mutation' }]
    : [{ name: 'read', access: 'read' }] };
}

export function validateMemberSubscriptions(manifest: { pluginId: string; memberSubscriptions?: MemberSubscription[] | undefined;
  services?: PluginServiceDeclaration[] | undefined }) {
  const ids = new Set<string>();
  const services = new Set<string>();
  for (const raw of manifest.memberSubscriptions ?? []) {
    const offer = memberSubscriptionSchema.parse(raw);
    if (ids.has(offer.id) || services.has(offer.serviceId) || !offer.serviceId.startsWith(manifest.pluginId + '.')) {
      throw new Error('Subscription IDs and services must be unique and owned by the declaring plugin.');
    }
    ids.add(offer.id);
    services.add(offer.serviceId);
    const labels = [offer.labelKey, ...(offer.kind === 'internal' ? offer.choices.map(c => c.labelKey) : [])];
    if (labels.some(label => !label.startsWith(manifest.pluginId + '.'))) throw new Error('Subscription labels must belong to the provider.');
    if (offer.kind === 'internal' && new Set(offer.choices.map(c => c.id)).size !== offer.choices.length) throw new Error('Duplicate subscription choice.');
    const declared = manifest.services?.find(s => s.serviceId === offer.serviceId);
    const expected = memberSubscriptionService(offer).methods;
    if (!declared || declared.methods.length !== expected.length || expected.some(m =>
      !declared.methods.some(d => d.name === m.name && d.access === m.access && d.availability !== 'installed'))) {
      throw new Error('Subscription service methods must match their declaration.');
    }
  }
}

export function registerMemberSubscription(offer: MemberSubscription,
  read: (call: PluginServiceCallContext) => Promise<MemberSubscriptionState>,
  set?: (call: PluginServiceCallContext, choice: string) => Promise<MemberSubscriptionState>): PluginServiceRegistration {
  if ((offer.kind === 'internal') !== Boolean(set)) throw new Error('Internal subscription services require a setter.');
  return { serviceId: offer.serviceId, methods: [
    { name: 'read', access: 'read', inputSchema: z.object({}).strict(), outputSchema: memberSubscriptionState,
      handler: (_raw, call) => read(call) },
    ...(set && offer.kind === 'internal' ? [{ name: 'set', access: 'mutation' as const, inputSchema: memberSubscriptionChoice, outputSchema: memberSubscriptionState,
      handler: (raw: unknown, call: PluginServiceCallContext) => {
        const { choice } = memberSubscriptionChoice.parse(raw);
        if (!offer.choices.some(c => c.id === choice)) throw new Error('Unknown subscription choice.');
        return set(call, choice);
      } }] : [])
  ] };
}
