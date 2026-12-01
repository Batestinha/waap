import { describe, expect, it, vi } from 'vitest';
import { GroupManager } from '../src/platform/governance/groups/groupManager';
import { MockTransportAdapter } from './support/mockTransport';
import { createPluginWorkflowTransport } from '../src/platform/pluginRuntime/runtime/pluginWorkflowTransport';

describe('GroupManager.setGroupSubject', () => {
  it('updates WhatsApp and archive names when a workflow service renames an event group', async () => {
    const calls: string[] = [];
    const groupRegistryUpdate = vi.fn(async () => {
      calls.push('group-registry');
      return { count: 1 };
    });
    const waChatUpdate = vi.fn(async () => {
      calls.push('wa-chat');
      return { count: 1 };
    });
    const scopeLinkUpdate = vi.fn(async () => {
      calls.push('scope-links');
      return { count: 1 };
    });
    const db = {
      $transaction: vi.fn(async (operation: (tx: unknown) => Promise<void>) => {
        calls.push('transaction');
        await operation({
          groupRegistry: { updateMany: groupRegistryUpdate },
          waChat: { updateMany: waChatUpdate },
          waChatArchiveScopeLink: { updateMany: scopeLinkUpdate }
        });
      })
    };
    const transport = new MockTransportAdapter();
    transport.setGroupSubject = vi.fn(async () => {
      calls.push('whatsapp');
    });
    const manager = new GroupManager(db as never, undefined, 'account-a', 'binding-a');

    const workflow = createPluginWorkflowTransport(transport, manager);
    await workflow.setGroupSubject(' event-group@g.us ', " Bloco em 'Peninha' ");

    expect(calls).toEqual(['whatsapp', 'transaction', 'group-registry', 'wa-chat', 'scope-links']);
    expect(transport.setGroupSubject).toHaveBeenCalledWith('event-group@g.us', "Bloco em 'Peninha'");
    expect(groupRegistryUpdate).toHaveBeenCalledWith({
      where: { runtimeBindingId: 'binding-a', chatId: 'event-group@g.us' },
      data: { displayName: "Bloco em 'Peninha'" }
    });
    expect(waChatUpdate).toHaveBeenCalledWith({
      where: { runtimeBindingId: 'binding-a', chatId: 'event-group@g.us' },
      data: { displayName: "Bloco em 'Peninha'" }
    });
    expect(scopeLinkUpdate).toHaveBeenCalledWith({
      where: { whatsAppAccountId: 'account-a', runtimeBindingId: 'binding-a', chatId: 'event-group@g.us', validUntil: null },
      data: { displayName: "Bloco em 'Peninha'" }
    });
  });

  it('does not change cached names when WhatsApp rejects the rename', async () => {
    const transaction = vi.fn();
    const transport = new MockTransportAdapter();
    transport.setGroupSubject = vi.fn(async () => {
      throw new Error('not an admin');
    });
    const manager = new GroupManager({ $transaction: transaction } as never, undefined, 'account-a', 'binding-a');

    await expect(createPluginWorkflowTransport(transport, manager).setGroupSubject('event-group@g.us', 'Updated event title'))
      .rejects.toThrow('not an admin');
    expect(transaction).not.toHaveBeenCalled();
  });
});

describe('GroupManager follows a rename made in WhatsApp', () => {
  function dbWith(current: string) {
    const registryUpdate = vi.fn(async () => ({}));
    const waChatUpdate = vi.fn(async () => ({ count: 1 }));
    const scopeLinkUpdate = vi.fn(async () => ({ count: 1 }));
    const db = {
      groupRegistry: { findUnique: vi.fn(async () => ({ displayName: current, runtimeBindingId: 'binding-a' })) },
      $transaction: vi.fn(async (operation: (tx: unknown) => Promise<void>) => operation({
        groupRegistry: { update: registryUpdate }, waChat: { updateMany: waChatUpdate }, waChatArchiveScopeLink: { updateMany: scopeLinkUpdate }
      }))
    };
    return { db, registryUpdate, waChatUpdate, scopeLinkUpdate };
  }
  const follow = (db: unknown, name: string | undefined) => (new GroupManager(db as never, undefined, 'account-a', 'binding-a') as unknown as {
    backfillGroupDisplayName(groupId: string, chatId: string, displayName: string | undefined): Promise<void>;
  }).backfillGroupDisplayName('group-1', 'updates@g.us', name);

  it('replaces a real name with the one WhatsApp now reports (a person renamed it on their phone)', async () => {
    const { db, registryUpdate, waChatUpdate, scopeLinkUpdate } = dbWith('Atualizações de Topo & Maré');
    await follow(db, 'Atualizações de Magnélson');
    expect(registryUpdate).toHaveBeenCalledWith({ where: { id: 'group-1' }, data: { displayName: 'Atualizações de Magnélson' } });
    expect(waChatUpdate).toHaveBeenCalledWith({ where: { runtimeBindingId: 'binding-a', chatId: 'updates@g.us' }, data: { displayName: 'Atualizações de Magnélson' } });
    expect(scopeLinkUpdate).toHaveBeenCalledWith({ where: { runtimeBindingId: 'binding-a', chatId: 'updates@g.us', validUntil: null }, data: { displayName: 'Atualizações de Magnélson' } });
  });

  it('writes nothing when the name is unchanged or WhatsApp reports none', async () => {
    const same = dbWith('Atualizações de Magnélson');
    await follow(same.db, 'Atualizações de Magnélson');
    const none = dbWith('Atualizações de Magnélson');
    await follow(none.db, undefined);
    await follow(none.db, 'updates@g.us');
    expect(same.db.$transaction).not.toHaveBeenCalled();
    expect(none.db.$transaction).not.toHaveBeenCalled();
  });
});
