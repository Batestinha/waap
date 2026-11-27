import { performance } from 'node:perf_hooks';
import { logger } from '../logging/logger';
import type { NormalizedMessage } from '../transport/transportTypes';
import { commandInventoryForAssistant, type AssistantCommandSummary } from './context';

type InventoryInput = Parameters<typeof commandInventoryForAssistant>[0];
type LoadCommands = () => InventoryInput['commands'];
type ReadRevision = (actorId: string, privateChat: boolean) => Promise<string>;

export class AssistantCommandDiscovery {
  private readonly entries = new Map<string, { revision: string; expiresAt: number; summaries: AssistantCommandSummary[] }>();

  constructor(private readonly readRevision: ReadRevision) {}

  async discover(input: Omit<InventoryInput, 'commands'> & {
    loadCommands: LoadCommands;
    message: NormalizedMessage;
  }): Promise<AssistantCommandSummary[]> {
    const { loadCommands, message, ...options } = input;
    const started = performance.now();
    const privateChat = message.context === 'private';
    const revision = await this.readRevision(options.actorIdentityId, privateChat).catch(() => undefined);
    const key = JSON.stringify([
      options.actorIdentityId, options.plane, options.scopeId, options.groupId, options.groupWid,
      message.chatId, message.context, message.fromMe, message.hasMedia, message.type,
      message.replyTo?.snapshot?.authorWid, message.replyTo?.snapshot?.hasMedia, options.botCapabilities
    ]);
    const entry = this.entries.get(key);
    const hit = Boolean(revision && entry?.revision === revision && entry.expiresAt > Date.now());
    let fullInventoryScans = 0;
    try {
      if (hit) return entry!.summaries;
      fullInventoryScans++;
      const summaries = await commandInventoryForAssistant({ ...options, commands: loadCommands() });
      if (revision && revision === await this.readRevision(options.actorIdentityId, privateChat).catch(() => undefined)) {
        if (this.entries.size >= 128 && !this.entries.has(key)) this.entries.delete(this.entries.keys().next().value!);
        this.entries.set(key, { revision, summaries, expiresAt: Date.now() + 120_000 });
      }
      return summaries;
    } finally {
      logger.info({ stage: 'discovery', cached: hit, fullInventoryScans, durationMs: Math.round(performance.now() - started) },
        'Assistant command discovery completed');
    }
  }
}

export async function discoverAssistantCommands(input: Omit<InventoryInput, 'commands'> & {
  loadCommands: LoadCommands;
  message: NormalizedMessage;
}): Promise<AssistantCommandSummary[]> {
  const { loadCommands, message: _message, ...options } = input;
  return input.catalog?.commandDiscovery?.discover(input)
    ?? commandInventoryForAssistant({ ...options, commands: loadCommands() });
}
