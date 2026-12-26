import { contactsFor, requestAdmission, type Contact } from '../governance/units/publicContacts';
import { automationHold } from '../transport/accountRestrictions';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { UnitResolver } from '../governance/units/unitResolver';
import type { PrismaClient } from '@prisma/client';
import type { BotPlugin } from '../pluginRuntime/types';
import type { NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import type { BotSendOriginStore } from '../delivery/sendOrigin';
import type { TranslateFn } from '../i18n';
import type { PrivateContext, PrivateContextResolver } from '../governance/units/privateContextResolver';
import { acceptsInput, executePlugin, verifiedSelfChat } from './execution';

const continuation = z.object({
  actorId: z.string(), pluginId: z.string(), command: z.string(), profileId: z.string(), conversationId: z.string()
});
const selfPrompt = z.object({
  actorId: z.string(), pluginId: z.string(), profileId: z.string(), chatId: z.string()
});
const lifetime = 30 * 60 * 1000;

export async function dispatchConversation(input: {
  db: PrismaClient; accountId: string; bindingId: string; plugins: BotPlugin[];
  message: NormalizedMessage; actorId: string; selfId: string | undefined;
  peer: (chatId: string) => Promise<string | undefined>; origins: BotSendOriginStore;
  transport: Pick<TransportAdapter, 'sendText'>; translator: () => Promise<TranslateFn>;
  contexts: PrivateContextResolver;
  groupProfile?: string | undefined;
  ownsGroupWork?: (pluginId: string, channelUnitId?: string) => Promise<boolean>;
  directAssistant?: BotPlugin;
}) {
  const { db, message, accountId, actorId, plugins } = input;
  if ((message.context === 'group' && !plugins.some(plugin => plugin.onExecution && plugin.manifest.execution)) || !message.body.trim() || message.isHistoryMessage) return false;
  const self = message.fromMe;
  if (self && input.selfId !== actorId) return false;
  if (self && (message.context !== 'private' || !message.fromPrimaryPhone ||
    !verifiedSelfChat(message, input.selfId, await input.peer(message.chatId),
      (await input.origins.lookup([message.id])).has(message.id)))) return false;
  const bot = await db.bot.findUnique({ where: { whatsAppAccountId: accountId }, select: { id: true, revision: true } });
  if (!bot) return false;
  if (await automationHold(db, accountId)) return true;
  const botId = bot.id;
  const units = new UnitResolver(db, input.bindingId);
  const token = !self && message.context === 'private' && /^(\/\S+)\s+(w1-[a-f0-9]{16})$/i.exec(message.body.trim());
  const pending = token ? await db.botPluginRecord.findFirst({
    where: { botId, pluginId: '$private', key: token[2]!, updatedAt: { gt: new Date(Date.now() - lifetime) } }
  }) : null;
  const flow = pending ? continuation.parse(pending.value) : undefined;
  // A stale or misdirected answer cannot fall through to a different profile or the assistant.
  if (token && (!flow || flow.actorId !== actorId || flow.command !== token[1])) return true;
  const addressed = message.context === 'group' && /^\/unit\s+(.+?)\s+(\/\S+[\s\S]*)$/i.exec(message.body.trim());
  const text = addressed ? addressed[2]! : message.body;
  const actor = { id: actorId, binding: input.bindingId };
  let answered = false;
  const resolve = async (initial = false) => {
    const active = await db.bot.findUnique({ where: { id: botId, revision: bot.revision, whatsAppAccountId: accountId } });
    if (!active) return;
    if (message.context === 'group') {
      const row = await db.unitChat.findUnique({ where: { chatId: message.chatId }, include: { unit: true } });
      if (!row || !input.groupProfile) return;
      if (await units.profileForChat(message.chatId) !== input.groupProfile) return;
      if (addressed) {
        const choices = await contactsFor(db, botId, actor, message.chatId);
        const matches = choices.filter(c => c.label.toLowerCase() === addressed[1]!.trim().toLowerCase());
        if (matches.length !== 1 || !matches[0]?.allowed) return;
        return { unitId: matches[0].unitId, profileId: matches[0].botProfileId, ordinary: [] as string[], environment: 'group' as const };
      }
      return { unitId: row.unitId, profileId: input.groupProfile, ordinary: [] as string[],
        environment: row.unit.kind === 'COMMUNITY' ? 'community' as const : 'group' as const };
    }
    const route = self ? await db.botUnitSurface.findUnique({ where: { botId_surface: { botId, surface: 'self' } } }) : null;
    if (self) {
      if (!route) return;
      const units = await db.unit.findMany({ where: { ownerBotId: botId, kind: 'BOT' }, take: 2 });
      return units.length === 1 ? { profileId: route.profileId, unitId: units[0]!.id,
        ordinary: route.ordinarySelfPlugins, environment: 'self' as const } : undefined;
    }
    const explicit = await db.personalAccess.findMany({ where: { runtimeBindingId: input.bindingId, identityId: actorId } });
    if (explicit.some(item => !item.botProfileId)) return;
    input.contexts.invalidate(actorId);
    const contexts = await input.contexts.contextsFor(actorId);
    if (pending && flow) {
      if (pending.updatedAt.getTime() + lifetime <= Date.now()) return;
      const extra = (await contactsFor(db, botId, actor, flow.conversationId)).find(c =>
        c.unitId === pending.unitId && c.botProfileId === flow.profileId && c.allowed);
      if (extra && await units.profileForChat(flow.conversationId)) {
        return { profileId: flow.profileId, unitId: pending.unitId, ordinary: [] as string[], environment: 'private' as const };
      }
      if (!contexts.some(c => c.unitId === pending.unitId && c.botProfileId === flow.profileId) ||
        await units.profileForChat(flow.conversationId) !== flow.profileId ||
        await units.unitForChat(flow.conversationId) !== pending.unitId) return;
      return { profileId: flow.profileId, unitId: pending.unitId, ordinary: [] as string[], environment: 'private' as const };
    }
    const contacts = await contactsFor(db, botId, actor);
    const command = /^\/(services?|register|request)(?:\s+(.+))?$/i.exec(text.trim());
    const request = command && (/^service/i.test(command[1]!) || contacts.some(c =>
      c.admission === (command[1]!.toLowerCase() === 'register' ? 'REGISTER' : 'APPROVAL') &&
      c.label.toLowerCase() === command[2]?.trim().toLowerCase())) ? command : null;
    const personal = contexts.filter(c => c.source === 'PRIVATE');
    const choices: PrivateContext[] = [...contacts, ...personal.filter(p => !contacts.some(c => c.unitId === p.unitId))];
    const selection = request?.[2]?.trim().toLowerCase();
    const matches = choices.filter((c, i) => c.label.toLowerCase() === selection || String(i + 1) === selection);
    const menu = async () => {
      if (!initial || !choices.length) return;
      const t = await input.translator();
      await input.transport.sendText(message.chatId, [t('core.privateContext.question'),
        ...choices.map((c,i) => '/service ' + (i + 1) + ' · ' + c.label)].join('\n'));
      answered = true;
    };
    if (request && matches.length !== 1) { await menu(); return; }
    // A selected private service can coexist with a person's group contexts.
    // Never grant a public contact to the membership-based command router.
    const remembered = !request && await input.contexts.rememberedChoice(actorId, '$contact', choices);
    const context = request ? matches[0] : remembered || (contexts.length
      ? contexts.length === 1 ? contexts[0] : await input.contexts.rememberedChoice(actorId, undefined, contexts)
      : contacts.length === 1 ? contacts[0] : undefined);
    if (!context) {
      if (!contexts.length || personal.length > 1) await menu();
      return;
    }
    const contact: Contact | undefined = contacts.find(c => c.key === context.key);
    if (contact && !contact.allowed) {
      if (!initial) return;
      const verb = contact.admission === 'REGISTER' ? '/register ' : '/request ';
      let answer = contact.reply;
      if (contact.admission !== 'ENQUIRY') {
        const command = verb + contact.label;
        if (text.trim().toLowerCase() === command.toLowerCase()) {
          const admitted = await requestAdmission(db, contact, actorId);
          if (admitted) await input.contexts.remember({ identityId: actorId, pluginId: '$contact', context });
          answer = (admitted ? '✓ ' : '⏳ ') + contact.label;
        } else answer = contact.access === 'REQUESTED' ? '⏳ ' + contact.label : command;
      }
      if (answer) await input.transport.sendText(message.chatId, answer);
      answered = true;
      return;
    }
    if (request) {
      if (initial) {
        await input.contexts.remember({ identityId: actorId, pluginId: '$contact', context });
        if (context.source === 'PRIVATE' && !contact) await input.contexts.remember({ identityId: actorId, context });
        await input.transport.sendText(message.chatId, context.label);
        answered = true;
      }
      return;
    }
    return { profileId: context.botProfileId, unitId: context.unitId, ordinary: [] as string[], environment: 'private' as const,
      independent: !!contact?.independent, fallback: contact?.reply };
  };
  const target = await resolve(true);
  if (!target) return answered || !!token || !!addressed;
  const personal = target.environment === 'self' || target.independent || !!await db.unit.findFirst({
    where: { id: target.unitId, ownerIdentityId: actorId }, select: { id: true }
  });
  const handlers = input.directAssistant && personal ? [...plugins, input.directAssistant] : plugins;
  const prompt = self && message.replyTo ? await db.botPluginRecord.findUnique({
    where: { botId_unitId_pluginId_key: { botId, unitId: target.unitId, pluginId: '$prompt', key: message.replyTo.messageId } }
  }) : null;
  const owner = prompt ? selfPrompt.safeParse(prompt.value).data : undefined;
  if (prompt && (!owner || owner.actorId !== actorId || owner.profileId !== target.profileId ||
    owner.chatId !== message.chatId || prompt.updatedAt.getTime() + lifetime <= Date.now())) return true;
  let handled = false;
  for (const plugin of handlers) {
    if (!plugin.onExecution || !plugin.manifest.execution?.environments.includes(target.environment)) continue;
    if (plugin === input.directAssistant && handled) continue;
    const pluginId = plugin.manifest.pluginId;
    if ((flow && flow.pluginId !== pluginId) || (owner && owner.pluginId !== pluginId)) continue;
    const matches = (list: string[]) => acceptsInput(plugin, target.environment, text, !self || list.includes(pluginId),
      !!prompt && owner?.pluginId === pluginId && prompt.updatedAt.getTime() + lifetime > Date.now());
    if (!matches(target.ordinary)) continue;
    if (message.context === 'group' && !(await db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: target.profileId } }, select: { enabled: true }
    }))?.enabled) continue;
    if (message.context === 'group' && input.ownsGroupWork && !await input.ownsGroupWork(pluginId, addressed ? target.unitId : undefined)) continue;
    if (plugin === input.directAssistant) {
      const active = await db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId, botProfileId: target.profileId } } });
      if (!active?.enabled || (active.configJson as { personalMessages?: boolean } | null)?.personalMessages !== true) continue;
      if (!self && !target.independent) {
        const unit = await db.unit.findUnique({ where: { id: target.unitId }, select: { kind: true } });
        if (unit?.kind !== 'PERSONAL') continue;
      }
    }
    const claim = pending ?? prompt;
    if (claim && !(await db.botPluginRecord.deleteMany({ where: {
      botId, unitId: claim.unitId, pluginId: claim.pluginId, key: claim.key, updatedAt: claim.updatedAt
    } })).count) return true;
    const result = await executePlugin(db, plugin, {
      botId, unitId: target.unitId, profileId: target.profileId, environment: target.environment, actorId,
      ...(flow && pending && { origin: { conversationId: flow.conversationId, workflowId: pending.key } }),
      conversation: { id: message.chatId, messageId: message.id, text: flow?.command ?? text, ...(message.replyTo && { replyTo: message.replyTo.messageId }) }
    }, async () => {
      const now = await resolve();
      return now?.unitId === target.unitId && now.profileId === target.profileId && matches(now.ordinary);
    }, await input.translator());
    if (!result) continue;
    handled = true;
    if (result.reply) {
      if (self && result.expectReply || result.continuePrivatelyWith) {
        await db.botPluginRecord.deleteMany({ where: { botId, unitId: target.unitId, pluginId: { in: ['$private', '$prompt'] },
          updatedAt: { lte: new Date(Date.now() - lifetime) } } });
      }
      let reply = result.reply;
      if (result.continuePrivatelyWith) {
        const command = result.continuePrivatelyWith;
        if (message.context !== 'group' || !plugin.manifest.execution.environments.includes('private') ||
          !/^\/\S+$/.test(command) || !plugin.manifest.commands.includes(command) || !reply.includes('{continuation}')) {
          throw new Error('Invalid private continuation.');
        }
        const key = 'w1-' + randomUUID().replaceAll('-', '').slice(0, 16);
        await db.botPluginRecord.create({ data: { botId, unitId: target.unitId, pluginId: '$private', key,
          value: { actorId, pluginId, command, profileId: target.profileId, conversationId: message.chatId } } });
        reply = reply.replace('{continuation}', command + ' ' + key);
      }
      const sent = await input.transport.sendText(message.chatId, reply);
      if (self && result.expectReply && sent.messageId) await db.botPluginRecord.create({ data: {
        botId, unitId: target.unitId, pluginId: '$prompt', key: sent.messageId, value: { actorId, pluginId, profileId: target.profileId, chatId: message.chatId }
      } });
    }
  }
  if (!handled && target.independent && target.fallback) {
    const current = await resolve();
    if (current?.unitId === target.unitId && current.profileId === target.profileId && current.fallback === target.fallback)
      await input.transport.sendText(message.chatId, target.fallback);
  }
  return handled || !!token || !!prompt || !!target.independent || !!addressed;
}
