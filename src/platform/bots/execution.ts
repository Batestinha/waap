import { activeUnit, serving } from '../governance/units/authority';
import { automationHold } from '../transport/accountRestrictions';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { BotExecutionContext, Environment } from '../../../packages/plugin-sdk/src/execution';
import type { BotPlugin } from '../pluginRuntime/types';
import type { NormalizedMessage } from '../transport/transportTypes';

type Invocation = Pick<BotExecutionContext, 'actorId' | 'conversation' | 'origin' | 'environment' | 'botId' | 'unitId' | 'profileId'>;

export function acceptsInput(plugin: BotPlugin, environment: Environment, text: string, ordinary: boolean, prompt: boolean) {
  if (!plugin.onExecution || !plugin.manifest.execution?.environments.includes(environment)) return false;
  const command = text.trim().split(/\s+/)[0]?.toLowerCase();
  if (command?.startsWith('/')) return plugin.manifest.commands.some(c => c.split(/\s+/)[0]?.toLowerCase() === command);
  return ordinary || prompt;
}

export function verifiedSelfChat(message: NormalizedMessage, selfId: string | undefined, peerId: string | undefined, echo: boolean) {
  return !!selfId && selfId === peerId && message.context === 'private' && message.fromMe === true &&
    message.fromPrimaryPhone === true && !message.isHistoryMessage && !echo;
}

/** The host supplies all keys. No plugin receives a database client, actor credentials or an arbitrary send primitive. */
export async function executePlugin(db: PrismaClient, plugin: BotPlugin, target: Invocation,
  stillAllowed: () => Promise<boolean>, translate?: BotExecutionContext['t']) {
  const { botId, unitId, profileId, environment } = target;
  const { pluginId, execution, requiredBotCapabilities, requiredPermissions } = plugin.manifest;
  if (!plugin.onExecution || !execution?.environments.includes(environment)) return;
  // This handler only provides scoped storage and plain replies. Privileged operations use the existing policy engine.
  if (requiredBotCapabilities.length || requiredPermissions.length) return;
  const where = { pluginId_botProfileId: { pluginId, botProfileId: profileId } };
  const instance = await db.pluginInstance.findUnique({ where });
  if (!instance?.enabled || !await stillAllowed()) return;
  const config = await plugin.manifest.configSchema.parseAsync(instance.configJson);
  const check = async () => {
    const current = await db.pluginInstance.findUnique({ where, select: { id: true, enabled: true, updatedAt: true } });
    if (!current?.enabled || current.id !== instance.id || current.updatedAt.getTime() !== instance.updatedAt.getTime() || !await stillAllowed()) {
      throw new Error('The active plugin assignment changed.');
    }
  };
  const record = (key: string) => {
    if (!key || key.length > 200) throw new Error('Invalid plugin storage key.');
    return { botId, unitId, pluginId, key };
  };
  const result = await plugin.onExecution({
    ...target, version: 1, capabilities: ['storage'], config,
    t: translate ?? ((key, values) => (plugin.manifest.defaultMessages[key] ?? key)
      .replace(/\{(\w+)\}/g, (match, field) => values?.[field] ?? match)),
    storage: {
      async read(key) {
        await check();
        return (await db.botPluginRecord.findUnique({ where: { botId_unitId_pluginId_key: record(key) } }))?.value as
          Awaited<ReturnType<BotExecutionContext['storage']['read']>>;
      },
      async write(key, content) {
        await check();
        const value = content ?? Prisma.JsonNull;
        const id = record(key);
        await db.botPluginRecord.upsert({ where: { botId_unitId_pluginId_key: id }, create: { ...id, value }, update: { value } });
      },
      async remove(key) {
        await check();
        await db.botPluginRecord.deleteMany({ where: record(key) });
      }
    }
  });
  await check();
  return result ?? (target.conversation ? undefined : {});
}

/** Call from an authenticated operator action, scheduler or integration. No WhatsApp config is loaded. */
export async function runBotTask(db: PrismaClient, plugin: BotPlugin, botId: string,
  environment: 'console' | 'background' | 'integration', actorId?: string, unitId?: string) {
  const where = { botId_surface: { botId, surface: 'bot' } };
  const bot = await db.bot.findUniqueOrThrow({ where: { id: botId }, select: { whatsAppAccountId: true } });
  if (await automationHold(db, bot.whatsAppAccountId)) throw new Error('WhatsApp automation is paused for this account.');
  if (unitId) {
    const resolve = async () => {
      const unit = await db.unit.findUnique({ where: { id: unitId }, select: { kind: true } });
      if (!unit || !['SERVICE','SHARED'].includes(unit.kind)) return;
      const pool = await serving(db, unitId);
      if (pool && activeUnit(pool.owner)) return pool.members.find(m => m.botId === botId)?.profileId;
    };
    const profileId = await resolve();
    if (!profileId) throw new Error('Choose an active unit served by this bot.');
    return executePlugin(db, plugin, { botId, profileId, unitId, environment, ...(actorId && { actorId }) },
      async () => !(await automationHold(db, bot.whatsAppAccountId)) && await resolve() === profileId);
  }
  const route = await db.botUnitSurface.findUnique({ where });
  const units = await db.unit.findMany({ where: { ownerBotId: botId, kind: 'BOT' }, take: 2 });
  if (!route || units.length !== 1) throw new Error('Assign one bot-wide unit and profile.');
  return executePlugin(db, plugin, { botId, profileId: route.profileId, unitId: units[0]!.id,
    environment, ...(actorId && { actorId }) }, async () => !(await automationHold(db, bot.whatsAppAccountId)) &&
      (await db.botUnitSurface.findUnique({ where }))?.profileId === route.profileId);
}
