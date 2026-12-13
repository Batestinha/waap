import { describe, expect, it, vi } from 'vitest';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';
import {
  AccountReadReceiptService,
  markReadAfterAdmission,
  type ReadReceiptCandidate
} from '../src/runtime/accountRuntime/readReceiptPolicy';

describe('AccountReadReceiptService', () => {
  it.each(['group', 'private'] as const)('uses the active profile decision for %s', async context => {
    const fixture = serviceFixture();
    const incoming = message(context);
    expect(await fixture.service.markProcessedMessageRead({ message: incoming, sendReceipt: false })).toBe('ineligible');
    expect(fixture.markMessageRead).not.toHaveBeenCalled();
    expect(await fixture.service.markProcessedMessageRead(candidate(incoming))).toBe('marked');
    expect(fixture.markMessageRead).toHaveBeenCalledWith(incoming.id, new Date('2026-10-04T10:11:12.345Z'));
  });

  it('never marks outgoing messages', async () => {
    const fixture = serviceFixture();
    const outgoing = message('private', { fromMe: true });

    await expect(fixture.service.markProcessedMessageRead(candidate(outgoing))).resolves.toBe('ineligible');
    expect(fixture.markMessageRead).not.toHaveBeenCalled();
  });

  it('logs failures without rejecting or retrying', async () => {
    const fixture = serviceFixture();
    fixture.markMessageRead.mockRejectedValue(new Error('receipt failed'));

    await expect(fixture.service.markProcessedMessageRead(candidate(message('group')))).resolves.toBe('failed');
    expect(fixture.markMessageRead).toHaveBeenCalledOnce();
    expect(fixture.warn).toHaveBeenCalledWith(expect.objectContaining({
      messageId: 'false_group@g.us_message-1_member@lid',
      chatId: 'group@g.us'
    }), 'Unable to mark processed WhatsApp message as read');
  });

  it('warns only once when the transport capability is unavailable', async () => {
    const fixture = serviceFixture(false);

    await expect(fixture.service.markProcessedMessageRead(candidate(message('group')))).resolves.toBe('unsupported');
    await expect(fixture.service.markProcessedMessageRead(candidate(message('private')))).resolves.toBe('unsupported');
    expect(fixture.warn).toHaveBeenCalledOnce();
  });
});

describe('markReadAfterAdmission', () => {
  it.each(['ignored', 'archive-only', 'duplicate'] as const)('does not mark %s admissions', async (outcome) => {
    const markProcessedMessageRead = vi.fn(async () => 'marked' as const);

    await expect(markReadAfterAdmission({
      admission: { outcome },
      candidate: candidate(message('group')),
      marker: { markProcessedMessageRead }
    })).resolves.toBeUndefined();

    expect(markProcessedMessageRead).not.toHaveBeenCalled();
  });

  it('marks only after a processed admission has a resolved actor', async () => {
    const resolvedCandidate = candidate(message('private'));
    const markProcessedMessageRead = vi.fn(async () => 'marked' as const);

    await expect(markReadAfterAdmission({
      admission: { outcome: 'processed', accountId: 'account-1' },
      candidate: resolvedCandidate,
      marker: { markProcessedMessageRead }
    })).resolves.toBe('marked');

    expect(markProcessedMessageRead).toHaveBeenCalledWith(resolvedCandidate);
  });
});

function serviceFixture(capability = true) {
  const markMessageRead = vi.fn(async () => undefined);
  const warn = vi.fn();
  const service = new AccountReadReceiptService({
    transport: capability ? { markMessageRead } : {},
    logger: { warn } as never,
    now: () => new Date('2026-10-04T10:11:12.345Z')
  });
  return { service, markMessageRead, warn };
}

function candidate(incoming: NormalizedMessage): ReadReceiptCandidate {
  return {
    message: incoming,
    sendReceipt: true
  };
}

function message(
  context: NormalizedMessage['context'],
  overrides: Partial<NormalizedMessage> = {}
): NormalizedMessage {
  const group = context === 'group';
  return {
    id: group
      ? 'false_group@g.us_message-1_member@lid'
      : 'false_user@s.whatsapp.net_message-1',
    chatId: group ? 'group@g.us' : 'user@s.whatsapp.net',
    authorWid: 'member@lid',
    senderWid: 'member@lid',
    fromMe: false,
    timestamp: new Date('2026-10-04T10:00:00.000Z'),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    context,
    links: [],
    mentions: [],
    ...overrides
  };
}
