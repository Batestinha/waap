import type { PrismaClient } from '@prisma/client';
import type { BotPlugin } from '../pluginRuntime/types';
import type { NormalizedMessage, TransportAdapter } from '../transport/transportTypes';
import type { BotSendOriginStore } from '../delivery/sendOrigin';
import type { TranslateFn } from '../i18n';
import type { PrivateContextResolver } from '../governance/units/privateContextResolver';
import { acceptsInput, executePlugin, verifiedSelfChat } from './execution';

export async function dispatchConversation(input: {
  db: PrismaClient; accountId: string; bindingId: string; plugins: BotPlugin[];
  message: NormalizedMessage; actorId: string; selfId: string | undefined;
  peer: (chatId: string) => Promise<string | undefined>; origins: BotSendOriginStore;
  transport: Pick<TransportAdapter, 'sendText'>; translator: () => Promise<TranslateFn>;
  contexts: PrivateContextResolver;
  groupProfile?: string | undefined;
}) {
  const { db, message, accountId, actorId, plugins } = input;
  if (!plugins.some(plugin => plugin.onExecution && plugin.manifest.execution) || !message.body.trim() || message.isHistoryMessage) return false;
  const self = message.fromMe;
  if (self && (message.context !== 'private' || !message.fromPrimaryPhone ||
    !verifiedSelfChat(message, input.selfId, await input.peer(message.chatId),
      (await input.origins.lookup([message.id])).has(message.id)))) return false;
  const bot = await db.bot.findUnique({ where: { whatsAppAccountId: accountId }, select: { id: true, revision: true } });
  if (!bot) return false;
  const botId = bot.id;
  const resolve = async () => {
    const active = await db.bot.findUnique({ where: { id: botId, revision: bot.revision, whatsAppAccountId: accountId } });
    if (!active) return;
    if (message.context === 'group') {
      const row = await db.unitChat.findUnique({ where: { chatId: message.chatId }, include: { unit: true } });
      if (!row || !input.groupProfile) return;
      const group = await db.groupRegistry.findFirst({ where: { chatId: message.chatId, runtimeBindingId: input.bindingId,
        standsAside: false, enrollmentStatus: 'ENROLLED', chatProfiles: { some: { botProfileId: input.groupProfile } } } });
      if (!group) return;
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
    const contexts = await input.contexts.contextsFor(actorId);
    const context = contexts.length === 1 ? contexts[0] : contexts.length ? await input.contexts.rememberedChoice(actorId, undefined, contexts) : undefined;
    if (contexts.length && !context) return;
    const profileId = context?.botProfileId ?? route?.profileId;
    if (!profileId) return;
    return { profileId, unitId: context?.unitId ?? 'direct:person:' + actorId, ordinary: [] as string[], environment: 'private' as const };
  };
  const target = await resolve();
  if (!target) return false;
  let handled = false;
  for (const plugin of plugins) {
    const pluginId = plugin.manifest.pluginId;
    const ordinary = !self || target.ordinary.includes(pluginId);
    const prompt = self && message.replyTo ? await db.botPluginRecord.findUnique({
      where: { botId_unitId_pluginId_key: { botId, unitId: target.unitId, pluginId: '$prompt', key: message.replyTo.messageId } }
    }) : null;
    const matches = (list: string[]) => acceptsInput(plugin, target.environment, message.body, !self || list.includes(pluginId),
      !!prompt && prompt.value === pluginId && prompt.updatedAt.getTime() + 1800000 > Date.now());
    if (!matches(target.ordinary) || (self && !ordinary && !prompt && !message.body.trim().startsWith('/'))) continue;
    const result = await executePlugin(db, plugin, {
      botId, unitId: target.unitId, profileId: target.profileId, environment: target.environment, actorId,
      conversation: { id: message.chatId, messageId: message.id, text: message.body, ...(message.replyTo && { replyTo: message.replyTo.messageId }) }
    }, async () => {
      const now = await resolve();
      return now?.unitId === target.unitId && now.profileId === target.profileId && matches(now.ordinary);
    }, await input.translator());
    if (!result) continue;
    handled = true;
    if (result.reply) {
      const sent = await input.transport.sendText(message.chatId, result.reply);
      if (self && sent.messageId) await db.botPluginRecord.create({ data: {
        botId, unitId: target.unitId, pluginId: '$prompt', key: sent.messageId, value: pluginId
      } });
    }
  }
  return handled;
}
