import { describe, expect, it, vi } from 'vitest';
import { chatOperationSchema, operateOperatorChat, operatorChatControlsForStatus, operatorGroupCapabilities } from '../src/platform/operatorConsole/whatsappOperations';
import { WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET } from '../src/platform/transport/capabilities';
import { TransportGroupNotFoundError, TransportGroupNotMemberError } from '../src/platform/transport/transportErrors';
import type { TransportStatusSnapshot } from '../src/platform/transport/transportTypes';

describe('account-specific WhatsApp controls', () => {
  it('casts an offered private choice through the native account and exposes the existing vote control', async () => {
    const transport = { deleteChat: vi.fn(), voteInPoll: vi.fn().mockResolvedValue(true) };
    const vote = { kind: 'message', action: 'vote', messageId: 'false_12@lid_ABC', options: ['First'] } as const;
    const payload = { version: 1, kind: 'poll', poll: { question: 'Pick one',
      options: [{ id: 'a', name: 'First', ordinal: 1 }, { id: 'b', name: 'Second', ordinal: 2 }],
      selectableOptionsCount: 1, allowAddOption: false, hideParticipantName: false } };
    await expect(operateOperatorChat(transport, '12@lid', { ...vote, options: ['First'] }, payload)).resolves.toEqual({ completed: true });
    expect(transport.voteInPoll).toHaveBeenCalledWith('12@lid', vote.messageId, ['First'], 1);
    await expect(operateOperatorChat(transport, '12@lid', { ...vote, options: ['First','Second'] }, payload)).rejects.toThrow('Too many');
    await expect(operateOperatorChat(transport, '12@lid', { ...vote, options: ['Other'] }, payload)).rejects.toThrow('offered');
    expect(transport.voteInPoll).toHaveBeenCalledTimes(1);
    expect(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET.has('voteInPoll')).toBe(true);
    expect(operatorChatControlsForStatus(undefined, method => method === 'voteInPoll').map(c => c.id)).toContain('message:vote');
  });

  it('requires explicit selections and sends an empty selection as a clear', async () => {
    const vote = { kind: 'message', action: 'vote', messageId: 'true_12@lid_ABC' } as const;
    const transport = { deleteChat: vi.fn(), voteInPoll: vi.fn().mockResolvedValue(true) };
    expect(chatOperationSchema.safeParse(vote).success).toBe(false);
    const clear = chatOperationSchema.parse({ ...vote, options: [] });
    if (clear.kind !== 'message' || clear.action !== 'vote' || !clear.options) throw new Error('Expected a poll vote');
    await expect(operateOperatorChat(transport, '12@lid', { ...vote, options: clear.options })).resolves.toEqual({ completed: true });
    expect(transport.voteInPoll).toHaveBeenCalledExactlyOnceWith('12@lid', vote.messageId, [], 1);
  });

  it('falls back to the linked Web device only when native voting has not sent anything', async () => {
    const vote = { kind: 'message', action: 'vote', messageId: 'false_12@lid_DEF', options: ['First'] } as const;
    const operation = { ...vote, options: [...vote.options] };
    const transport = { deleteChat: vi.fn(), voteInPoll: vi.fn().mockResolvedValue(false), operateChat: vi.fn().mockResolvedValue({ completed: true }) };
    await expect(operateOperatorChat(transport, '12@lid', operation)).resolves.toEqual({ completed: true });
    expect(transport.operateChat).toHaveBeenCalledWith('12@lid', operation);
    transport.voteInPoll.mockRejectedValueOnce(new Error('Acknowledgement lost'));
    await expect(operateOperatorChat(transport, '12@lid', operation)).rejects.toThrow('Acknowledgement lost');
    expect(transport.operateChat).toHaveBeenCalledTimes(1);
  });

  it('deletes local conversations through the native owner without a linked Web provider', async () => {
    const transport = { deleteChat: vi.fn().mockResolvedValue(true) };
    await expect(operateOperatorChat(transport, 'fixture@g.us', { kind: 'delete' })).resolves.toEqual({ completed: true });
    expect(transport.deleteChat).toHaveBeenCalledWith('fixture@g.us');
    expect(WHATSMEOW_DAEMON_TRANSPORT_METHOD_NAME_SET.has('deleteChat')).toBe(true);
    expect(operatorChatControlsForStatus(undefined, method => method === 'deleteChat').some(control => control.id === 'delete')).toBe(true);
  });

  it('does not retry native deletion through Web after an uncertain failure', async () => {
    const failure = new Error('Acknowledgement lost');
    const transport = { deleteChat: vi.fn().mockRejectedValue(failure), operateChat: vi.fn() };
    await expect(operateOperatorChat(transport, 'fixture@g.us', { kind: 'delete' })).rejects.toBe(failure);
    expect(transport.operateChat).not.toHaveBeenCalled();
  });

  it('preserves an incomplete deletion result and keeps other operations on their existing provider', async () => {
    const transport = { deleteChat: vi.fn().mockResolvedValue(false), operateChat: vi.fn().mockResolvedValue({ name: 'Fixture' }) };
    await expect(operateOperatorChat(transport, 'fixture@g.us', { kind: 'delete' })).resolves.toEqual({ completed: false });
    await expect(operateOperatorChat(transport, 'fixture@g.us', { kind: 'inspect' })).resolves.toEqual({ name: 'Fixture' });
    expect(transport.operateChat).toHaveBeenCalledTimes(1);
  });

  it.each([new TransportGroupNotFoundError('Gone'), new TransportGroupNotMemberError()])('keeps local chat controls without granting group permissions (%s)', async (failure) => {
    const transport = { getGroupCapabilities: vi.fn().mockRejectedValue(failure) };
    const group = await operatorGroupCapabilities(transport, 'fixture@g.us');
    expect(group).not.toBeNull();
    expect(Object.values(group!)).toEqual(expect.arrayContaining([false]));
    expect(Object.values(group!).every(value => value === false)).toBe(true);
    expect(operatorChatControlsForStatus(undefined, () => true).some(control => control.id === 'delete')).toBe(true);
  });

  it.each([new Error('Connection unavailable'), new Error('forbidden')])('propagates unclassified failures instead of treating them as group absence (%s)', async (failure) => {
    await expect(operatorGroupCapabilities({ getGroupCapabilities: vi.fn().mockRejectedValue(failure) }, 'fixture@g.us')).rejects.toBe(failure);
  });

  it('does not query group permissions for private conversations', async () => {
    const transport = { getGroupCapabilities: vi.fn() };
    await expect(operatorGroupCapabilities(transport, 'fixture@lid')).resolves.toBeNull();
    expect(transport.getGroupCapabilities).not.toHaveBeenCalled();
  });
  it.each([true, false, undefined])('requires positive business-account evidence for labels (%s)', (chatLabels) => {
    const status: TransportStatusSnapshot = { mode: 'hybrid', fallbackActive: false, components: [{
      providerId: 'whatsmeow', role: 'primary', state: 'ready', ready: true, connected: true,
      ...(chatLabels === undefined ? {} : { accountFeatures: { chatLabels } })
    }] };
    const controls = operatorChatControlsForStatus(status, () => true);
    const labels = controls.find(control => control.id === 'labels');
    expect(labels && 'availability' in labels && labels.availability.enabled).toBe(chatLabels === true);
    expect(controls.some(control => control.id === 'message:forward')).toBe(true);
  });

  it('keeps transport-owned operations filtered when the provider is unavailable', () => {
    const controls = operatorChatControlsForStatus(undefined, () => false);
    expect(controls.some(control => control.id === 'message:forward')).toBe(false);
    const labels = controls.find(control => control.id === 'labels');
    expect(labels && 'availability' in labels && labels.availability.enabled).toBe(false);
  });
});
