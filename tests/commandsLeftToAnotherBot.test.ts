import { describe, expect, it, vi } from 'vitest';
import { commandsLeftToAnotherBot } from '../src/platform/governance/commandsLeftToAnotherBot';

const input = { runtimeBindingId: 'bot-b', chatId: 'group@g.us' };
const dbWith = (own: { scopes: Array<{ id: string }> } | null, other: { id: string } | null) => ({
  groupRegistry: { findUnique: vi.fn(async () => own), findFirst: vi.fn(async () => other) }
});

describe('commandsLeftToAnotherBot', () => {
  it('leaves commands to the running bot that manages the group when this bot has no scope there', async () => {
    const db = dbWith({ scopes: [] }, { id: 'group-of-bot-a' });
    await expect(commandsLeftToAnotherBot(db as never, input)).resolves.toBe(true);
    expect(db.groupRegistry.findFirst).toHaveBeenCalledWith({
      where: {
        chatId: 'group@g.us', runtimeBindingId: { not: 'bot-b' }, enrollmentStatus: 'ENROLLED',
        managementMode: { in: ['ASSIST', 'MANAGE'] }, scopes: { some: {} },
        binding: { desiredRunning: true, whatsAppSession: { state: 'READY' } }
      },
      select: { id: true }
    });
    await expect(commandsLeftToAnotherBot(dbWith(null, { id: 'group-of-bot-a' }) as never, input)).resolves.toBe(true);
  });

  it('answers where this bot has a scope, whoever else is there', async () => {
    const db = dbWith({ scopes: [{ id: 'scope-link' }] }, { id: 'group-of-bot-a' });
    await expect(commandsLeftToAnotherBot(db as never, input)).resolves.toBe(false);
    expect(db.groupRegistry.findFirst).not.toHaveBeenCalled();
  });

  it('answers as before when no other running bot manages the group', async () => {
    await expect(commandsLeftToAnotherBot(dbWith({ scopes: [] }, null) as never, input)).resolves.toBe(false);
  });
});
