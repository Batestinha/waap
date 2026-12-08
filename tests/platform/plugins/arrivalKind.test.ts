import { describe, expect, it, vi } from 'vitest';
import { arrivalAction, memoryArrivalRequests, withApprovedRequestMemory } from '../../../src/platform/pluginRuntime/runtime/arrivalKind';
import type { TransportAdapter } from '../../../src/platform/transport/transportTypes';

describe('arrival kinds', () => {
  it('leaves every other change as the transport reported it', async () => {
    for (const action of ['leave', 'remove', 'promote', 'demote', 'membership_request', 'membership_approved', 'unknown'] as const) {
      expect(await arrivalAction({ action, chatId: 'g@g.us', actorIdentityId: 'admin', affectedIdentityIds: ['someone'] })).toBe(action);
    }
  });

  it('is an add when several people arrive and only some had asked', async () => {
    const requests = memoryArrivalRequests();
    await requests.remember('g@g.us', ['asked']);
    expect(await arrivalAction({ action: 'join', chatId: 'g@g.us', actorIdentityId: 'admin', affectedIdentityIds: ['asked', 'other'], requests }))
      .toBe('add');
    // The request is kept for the person's own arrival.
    expect(await arrivalAction({ action: 'join', chatId: 'g@g.us', actorIdentityId: 'admin', affectedIdentityIds: ['asked'], requests }))
      .toBe('membership_approved');
  });

  it('a request in one group says nothing about another', async () => {
    const requests = memoryArrivalRequests();
    await requests.remember('a@g.us', ['asked']);
    expect(await arrivalAction({ action: 'add', chatId: 'b@g.us', actorIdentityId: 'admin', affectedIdentityIds: ['asked'], requests }))
      .toBe('add');
  });

  it('remembers a request the bot approves before WhatsApp can report the arrival', async () => {
    const requests = memoryArrivalRequests();
    const order: string[] = [];
    const remember = requests.remember.bind(requests);
    requests.remember = async (chatId, ids) => { order.push('remembered'); await remember(chatId, ids); };
    const approveMembershipRequest = vi.fn(async () => { order.push('approved'); });
    const transport = withApprovedRequestMemory({ approveMembershipRequest, getCurrentBotWid: async () => 'bot@c.us' } as unknown as TransportAdapter,
      requests, async (wid) => `identity:${wid}`, () => undefined);
    await transport.approveMembershipRequest('g@g.us', 'asker@c.us');
    expect(order).toEqual(['remembered', 'approved']);
    expect(approveMembershipRequest).toHaveBeenCalledWith('g@g.us', 'asker@c.us');
    expect(await transport.getCurrentBotWid()).toBe('bot@c.us');
    expect(await requests.approved('g@g.us', ['identity:asker@c.us'])).toBe(true);
  });

  it('approves even when the request cannot be remembered', async () => {
    const approveMembershipRequest = vi.fn(async () => undefined);
    const onError = vi.fn();
    const transport = withApprovedRequestMemory({ approveMembershipRequest } as unknown as TransportAdapter,
      memoryArrivalRequests(), async () => { throw new Error('no identity'); }, onError);
    await transport.approveMembershipRequest('g@g.us', 'asker@c.us');
    expect(approveMembershipRequest).toHaveBeenCalledOnce();
    expect(onError).toHaveBeenCalledOnce();
  });
});
