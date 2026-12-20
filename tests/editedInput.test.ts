import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { LiveInputWindow, liveInput, withdrawProposal } from '../src/platform/whatsapp/editedInput';
import { admitInboundMessage, type InboundMessageAdmissionCallbacks } from '../src/runtime/accountRuntime/inboundMessageAdmission';
import type { NormalizedMessage } from '../src/platform/transport/transportTypes';

function fixture() {
  const inputs = new LiveInputWindow();
  const now = new Date();
  const original: NormalizedMessage = {
    id: 'false_member@lid_A123', chatId: 'member@lid', senderWid: 'member@lid', authorWid: 'member@lid',
    body: 'm/stickers subscribe', type: 'chat', hasMedia: false, fromMe: false, context: 'private',
    links: [], mentions: [], timestamp: new Date(+now - 20_000)
  };
  const edited: NormalizedMessage = { ...original, id: 'true_member@lid_A123', body: '/stickers subscribe',
    archive: { version: 1, disposition: 'user_content', sourceEventId: 'edit-1', observationKind: 'update',
      mutation: { kind: 'edit', occurredAt: now.toISOString() } } };
  const operate = vi.fn(async (_m: NormalizedMessage) => {
    const input = liveInput.getStore()!;
    input.actorId = 'user';
    if (!input.previous) input.route = 'unused';
    else { input.route = 'command'; input.replaced = true; }
  });
  const claim = vi.fn(async () => ({ claimed: true as const, accountId: 'a' }));
  const archive = vi.fn(async () => ({ archived: true }));
  function admit(message: NormalizedMessage, reason = 'update-event', receivedAt = now) {
    const update = message !== original;
    const callbacks: InboundMessageAdmissionCallbacks = {
      inputs, receivedAt, observation: { message, sourceEventId: update ? 'edit-1' : 'original', kind: update ? 'update' : 'content' },
      classify: async () => ({ disposition: update ? 'archive-only' : 'process-candidate', reason, accountId: 'a' }),
      archive, remember: vi.fn(), claim, release: vi.fn(), operate
    };
    return admitInboundMessage(callbacks);
  }
  return { original, edited, admit, operate, claim, archive, now };
}

describe('live message corrections', () => {
  it('archives every observation, runs the correction once and quotes the actual inbound id', async () => {
    const f = fixture();
    await f.admit(f.original);
    await Promise.all([f.admit(f.edited), f.admit(f.edited)]);
    expect(f.archive).toHaveBeenCalledTimes(3);
    expect(f.claim).toHaveBeenLastCalledWith(expect.objectContaining({ id: 'edit:edit-1' }), 'a');
    expect(f.operate).toHaveBeenCalledTimes(2);
    expect(f.operate).toHaveBeenLastCalledWith(expect.objectContaining({ id: f.original.id, body: '/stickers subscribe' }));
  });
  it('keeps archive sessions, foreign, historical, delayed, media, self and orphan updates inert', async () => {
    const f = fixture();
    await f.admit(f.edited);
    await f.admit(f.original);
    await f.admit(f.edited, 'archive_only');
    await f.admit(f.edited, 'update-event', new Date(+f.now + 900_000));
    for (const patch of [{ senderWid: 'other' }, { chatId: 'elsewhere' }, { fromMe: true }, { isHistoryMessage: true },
      { isEditedAfterReceivedAsHistory: true }, { hasMedia: true }, { isForwarded: true }, { archive: undefined }]) {
      await f.admit({ ...f.edited, ...patch });
    }
    expect(f.operate).toHaveBeenCalledTimes(1);
  });
  it('does not regress to a delayed revision or process an unchanged body', async () => {
    const f = fixture();
    await f.admit(f.original);
    await f.admit(f.edited);
    for (const delta of [100, -500]) {
      await f.admit({ ...f.edited, body: delta < 0 ? '/stickers unsubscribe' : f.edited.body,
        archive: { ...f.edited.archive!, sourceEventId: String(delta), mutation: { kind: 'edit', occurredAt: new Date(+f.now + delta).toISOString() } } });
    }
    expect(f.operate).toHaveBeenCalledTimes(2);
  });
  it('withdraws only an unapproved proposal and closes its exact prompts atomically', async () => {
    const change = vi.fn().mockResolvedValueOnce({ count: 1 }).mockResolvedValue({ count: 0 });
    const close = vi.fn();
    const tx = { workflowRun: { findUnique: async () => ({ id: 'run', revision: 3, actorIdentityId: 'a', chatId: 'chat' }), updateMany: change },
      flowPrompt: { updateMany: close } };
    const db = { $transaction: (fn: (value: typeof tx) => unknown) => fn(tx) } as unknown as PrismaClient;
    expect(await withdrawProposal(db, 'binding', 'other', 'chat', 'id')).toBe('blocked');
    expect(await withdrawProposal(db, 'binding', 'a', 'chat', 'id')).toBe('withdrawn');
    expect(await withdrawProposal(db, 'binding', 'a', 'chat', 'id')).toBe('blocked');
    expect(change).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
      revision: 3, approvals: { none: {} }, nodes: { none: {} }
    }) }));
    expect(close).toHaveBeenCalledOnce();
    expect(close).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({ subjectId: 'run' }) }));
  });
});
