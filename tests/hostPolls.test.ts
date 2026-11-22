import { describe, expect, it, vi } from 'vitest';
import { createHostPollCapabilities } from '../src/platform/polls/hostPolls';
import { publishDoasPoll } from '../src/plugins/official/doas/service';

function fixture() {
  let enabled = true;
  const sendPoll = vi.fn().mockResolvedValue({ messageId: 'poll-message-1' });
  const getPollSendReceipt = vi.fn().mockResolvedValue({ status: 'found', providerId: 'whatsmeow',
    messageId: 'poll-message-1', acceptedAt: '2026-11-22T12:00:00.000Z' });
  const releasePollSendReceipt = vi.fn().mockResolvedValue(true);
  const transport = { sendPoll, getPollSendReceipt, releasePollSendReceipt,
    getGroupCapabilities: vi.fn().mockResolvedValue({ botIsAdmin: true, canSend: true }) };
  const context = {
    pluginId: 'fixture.poll', manifest: { ownedData: [{ resource: 'transport.poll-history' }] },
    platform: { transport }, audit: { record: vi.fn().mockResolvedValue(undefined) },
    logger: { warn: vi.fn() }, ephemeralStore: { admitRateLimit: vi.fn().mockResolvedValue('admitted') },
    enabledFor: vi.fn(async () => enabled),
    coveredGroupsForScope: vi.fn().mockResolvedValue([{ groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE' }]),
    resolveStableIdentityById: vi.fn(async (identityId: string) => ({ identityId, canonicalWid: `${identityId}@c.us`, deliveryChatId: `${identityId}@c.us` })),
    resolveIdentityAddress: vi.fn(async (wid: string) => ({ identityId: wid.split('@')[0], canonicalWid: wid, deliveryChatId: wid })),
    getCurrentBotWid: vi.fn().mockResolvedValue('bot@c.us'),
    getGroupParticipants: vi.fn().mockResolvedValue([{ wid: 'recipient@c.us' }])
  };
  const capabilities = createHostPollCapabilities(context as never);
  return { capabilities, transport, audit: context.audit, sendPoll, getPollSendReceipt, releasePollSendReceipt,
    setEnabled: (next: boolean) => { enabled = next; } };
}

describe('host poll capability', () => {
  it('rejects a group outside the authoritative scope before sending', async () => {
    const h = fixture();
    await expect(h.capabilities.polls.publish({ scopeId: 'scope-1', actorIdentityId: 'actor', groupWid: 'other@g.us',
      input: { groupWid: 'group@g.us', question: 'Ready?', options: ['Yes', 'No'] } })).rejects.toThrow('target');
    expect(h.sendPoll).not.toHaveBeenCalled();
  });

  it('derives the target group ID and rejects an explicitly mismatched ID', async () => {
    const h = fixture();
    const request = { scopeId: 'scope-1', actorIdentityId: 'actor', groupWid: 'group@g.us',
      input: { groupWid: 'group@g.us', question: 'Ready?', options: ['Yes', 'No'] } };
    await expect(h.capabilities.polls.publish(request)).resolves.toMatchObject({ messageId: 'poll-message-1' });
    await expect(h.capabilities.polls.publish({ ...request, groupId: 'another-group' })).rejects.toThrow('managed group');
    expect(h.sendPoll).toHaveBeenCalledOnce();
  });

  it('keeps legacy doas audit names while delegating to the shared publisher', async () => {
    const h = fixture();
    await publishDoasPoll({ sender: h.transport, audit: h.audit,
      enabledFor: vi.fn().mockResolvedValue(true), configFor: vi.fn().mockResolvedValue({ enabled: true }) },
    { scopeId: 'scope-1', actorIdentityId: 'actor', actorWid: 'actor@c.us', groupWid: 'group@g.us',
      question: 'Ready?', options: ['Yes', 'No'] });
    expect(h.audit.record).toHaveBeenCalledWith(expect.objectContaining({ action: 'doas.poll.published',
      targetJson: expect.objectContaining({ pluginId: 'official.doas' }) }));
    expect(h.sendPoll).toHaveBeenCalledOnce();
  });

  it('publishes with caller-owned durable receipt and reconciles after disable', async () => {
    const h = fixture();
    const input = { groupWid: 'group@g.us', recipientIdentityId: 'recipient', recipientDeliveryChatId: 'recipient@c.us',
      idempotencyKey: 'poll-1', question: 'Ready?', options: ['Yes', 'No'] };
    await expect(h.capabilities.privatePolls.publish({ scopeId: 'scope-1', actorIdentityId: 'actor', groupWid: 'group@g.us', input })).resolves.toMatchObject({ messageId: 'poll-message-1' });
    expect(h.sendPoll).toHaveBeenCalledWith('recipient@c.us', 'Ready?', ['Yes', 'No'], expect.objectContaining({
      idempotencyKey: 'poll-1', historyHoldOwner: 'fixture.poll', requiredProviderId: 'whatsmeow'
    }));
    h.setEnabled(false);
    const cleanup = { groupWid: input.groupWid, recipientIdentityId: input.recipientIdentityId,
      recipientDeliveryChatId: input.recipientDeliveryChatId, idempotencyKey: input.idempotencyKey };
    await expect(h.capabilities.privatePolls.reconcile({ scopeId: 'scope-1', actorIdentityId: 'actor', groupWid: 'group@g.us', input: cleanup })).resolves.toMatchObject({ status: 'found' });
    await expect(h.capabilities.privatePolls.release({ scopeId: 'scope-1', actorIdentityId: 'actor', groupWid: 'group@g.us', input: cleanup })).resolves.toEqual({ released: true });
    expect(h.getPollSendReceipt).toHaveBeenCalled();
    expect(h.releasePollSendReceipt).toHaveBeenCalledWith('recipient@c.us', 'poll-1', 'fixture.poll', expect.anything());
  });
});
