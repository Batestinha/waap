import type { RuntimeContextBot } from '../types';

export function selectedRuntimeBot(bots: RuntimeContextBot[], runtimeBindingId: string): RuntimeContextBot | undefined {
  const selected = runtimeBindingId
    ? bots.find((bot) => bot.runtimeBindingId === runtimeBindingId)
    : undefined;
  return selected ?? (bots.length === 1 ? bots[0] : undefined);
}

export function runtimeBotReference(bot: RuntimeContextBot): string {
  return [
    bot.whatsAppAccountDisplayName,
    bot.whatsAppSessionDisplayName,
    bot.envFile
  ].filter((value): value is string => Boolean(value?.trim() && value !== bot.label)).join(' / ');
}

export function runtimeBotStatus(bot: RuntimeContextBot): string {
  if (bot.managed && bot.task === 'docker stop bot') {
    return 'stopping';
  }
  if (bot.managed && bot.task && !bot.running) {
    return 'starting';
  }
  return bot.running ? 'running' : 'stopped';
}
