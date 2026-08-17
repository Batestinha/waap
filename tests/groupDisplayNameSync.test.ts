import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { MockTransportAdapter } from './support/mockTransport';

describe('GroupManager.setGroupSubject', () => {
  it('updates WhatsApp and both operator-console group name stores', async () => {
    const calls: string[] = [];
    const groupRegistryUpdate = vi.fn(async () => {
      calls.push('group-registry');
      return { count: 1 };
    });
    const waChatUpdate = vi.fn(async () => {
      calls.push('wa-chat');
      return { count: 1 };
    });
    const db = {
      $transaction: vi.fn(async (operation: (tx: unknown) => Promise<void>) => {
        calls.push('transaction');
        await operation({
          groupRegistry: { updateMany: groupRegistryUpdate },
          waChat: { updateMany: waChatUpdate }
        });
      })
    };
    const transport = new MockTransportAdapter();
    transport.setGroupSubject = vi.fn(async () => {
      calls.push('whatsapp');
    });
    const manager = new GroupManager(db as never, undefined, 'account-a', 'binding-a');

    await manager.setGroupSubject(' event-group@g.us ', ' Updated event title ', transport);

    expect(calls).toEqual(['whatsapp', 'transaction', 'group-registry', 'wa-chat']);
    expect(transport.setGroupSubject).toHaveBeenCalledWith('event-group@g.us', 'Updated event title');
    expect(groupRegistryUpdate).toHaveBeenCalledWith({
      where: { runtimeBindingId: 'binding-a', chatId: 'event-group@g.us' },
      data: { displayName: 'Updated event title' }
    });
    expect(waChatUpdate).toHaveBeenCalledWith({
      where: { runtimeBindingId: 'binding-a', chatId: 'event-group@g.us' },
      data: { displayName: 'Updated event title' }
    });
  });

  it('does not change cached names when WhatsApp rejects the rename', async () => {
    const transaction = vi.fn();
    const transport = new MockTransportAdapter();
    transport.setGroupSubject = vi.fn(async () => {
      throw new Error('not an admin');
    });
    const manager = new GroupManager({ $transaction: transaction } as never, undefined, 'account-a', 'binding-a');

    await expect(manager.setGroupSubject('event-group@g.us', 'Updated event title', transport))
      .rejects.toThrow('not an admin');
    expect(transaction).not.toHaveBeenCalled();
  });
});
