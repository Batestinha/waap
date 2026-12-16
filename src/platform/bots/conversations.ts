import { automationHold } from '../transport/accountRestrictions';
import { randomUUID } from 'node:crypto';
import { z } from 'zod';
import { UnitResolver } from '../governance/units/unitResolver';
import type { PrismaClient } from '@prisma/client';
import type { BotPlugin } from '../pluginRuntime/types';
import type { NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import type { BotSendOriginStore } from '../delivery/sendOrigin';
import type { TranslateFn } from '../i18n';
import type { PrivateContextResolver } from '../governance/units/privateContextResolver';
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
  ownsGroupWork?: (pluginId: string) => Promise<boolean>;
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
  const resolve = async () => {
    const active = await db.bot.findUnique({ where: { id: botId, revision: bot.revision, whatsAppAccountId: accountId } });
    if (!active) return;
    if (message.context === 'group') {
      const row = await db.unitChat.findUnique({ where: { chatId: message.chatId }, include: { unit: true } });
      if (!row || !input.groupProfile) return;
      if (await units.profileForChat(message.chatId) !== input.groupProfile) return;
      return { unitId: row.unitId, profileId: input.groupProfile, ordinary: [] as string[],
        environment: row.unit.kind === 'COMMUNITY' ? 'community' as const : 'group' as const };
    }
    const route = await db.botRoute.findUnique({ where: { botId_surface: { botId, surface: self ? 'self' : 'public_pm' } } });
    if (self) {
      if (!route) return;
      const units = await db.unit.findMany({ where: { ownerBotId: botId, kind: 'ACCOUNT' }, take: 2 });
      return units.length === 1 ? { profileId: route.profileId, unitId: units[0]!.id,
        ordinary: route.ordinarySelfPlugins, environment: 'self' as const } : undefined;
    }
    const explicit = await db.privateChatProfile.findMany({ where: { runtimeBindingId: input.bindingId, identityId: actorId } });
    if (explicit.some(item => !item.botProfileId)) return;
    input.contexts.invalidate(actorId);
    const contexts = await input.contexts.contextsFor(actorId);
    if (pending && flow) {
      if (pending.updatedAt.getTime() + lifetime <= Date.now() ||
        !contexts.some(c => c.unitId === pending.unitId && c.botProfileId === flow.profileId) ||
        await units.profileForChat(flow.conversationId) !== flow.profileId ||
        await units.unitForChat(flow.conversationId) !== pending.unitId) return;
      return { profileId: flow.profileId, unitId: pending.unitId, ordinary: [] as string[], environment: 'private' as const };
    }
    const context = contexts.length === 1 ? contexts[0] : contexts.length ? await input.contexts.rememberedChoice(actorId, undefined, contexts) : undefined;
    if (contexts.length && !context) return;
    const profileId = context?.botProfileId ?? route?.profileId;
    if (!profileId) return;
    return { profileId, unitId: context?.unitId ?? 'direct:person:' + actorId, ordinary: [] as string[], environment: 'private' as const };
  };
  const target = await resolve();
  if (!target) return !!token;
  const personal = target.environment === 'self' || target.unitId === 'direct:person:' + actorId;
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
    const matches = (list: string[]) => acceptsInput(plugin, target.environment, message.body, !self || list.includes(pluginId),
      !!prompt && owner?.pluginId === pluginId && prompt.updatedAt.getTime() + lifetime > Date.now());
    if (!matches(target.ordinary)) continue;
    if (message.context === 'group' && !(await db.pluginInstance.findUnique({
      where: { pluginId_botProfileId: { pluginId, botProfileId: target.profileId } }, select: { enabled: true }
    }))?.enabled) continue;
    if (message.context === 'group' && input.ownsGroupWork && !await input.ownsGroupWork(pluginId)) continue;
    if (plugin === input.directAssistant) {
      const active = await db.pluginInstance.findUnique({ where: { pluginId_botProfileId: { pluginId, botProfileId: target.profileId } } });
      if (!active?.enabled || (active.configJson as { personalMessages?: boolean } | null)?.personalMessages !== true) continue;
      if (!self) {
        const person = await db.waIdentity.findUniqueOrThrow({ where: { id: actorId }, select: { displayName: true } });
        const unit = await db.unit.upsert({ where: { id: target.unitId }, create: { id: target.unitId, name: person.displayName || 'Private conversation',
          kind: 'PERSONAL' }, update: {} });
        if (unit.kind !== 'PERSONAL') continue;
      }
    }
    const claim = pending ?? prompt;
    if (claim && !(await db.botPluginRecord.deleteMany({ where: {
      botId, unitId: claim.unitId, pluginId: claim.pluginId, key: claim.key, updatedAt: claim.updatedAt
    } })).count) return true;
    const result = await executePlugin(db, plugin, {
      botId, unitId: target.unitId, profileId: target.profileId, environment: target.environment, actorId,
      ...(flow && pending && { origin: { conversationId: flow.conversationId, workflowId: pending.key } }),
      conversation: { id: message.chatId, messageId: message.id, text: flow?.command ?? message.body, ...(message.replyTo && { replyTo: message.replyTo.messageId }) }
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
  return handled || !!token || !!prompt;
}
