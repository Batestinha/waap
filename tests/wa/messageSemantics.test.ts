import { describe, expect, it } from 'vitest';
import { isTransportEmptyProtocolMessage, isTransportUndecodedPlaceholder, transportDecodeStatus } from '../../src/platform/transport/messageSemantics';
import type { NormalizedMessage } from '../../src/platform/transport/transportTypes';

describe('transport message semantics', () => {
  it('treats undecoded textual shells as placeholders even when displayText is absent', () => {
    const message = normalizedMessage({ body: '[text]' });

    expect(isTransportUndecodedPlaceholder(message)).toBe(true);
    expect(transportDecodeStatus(message)).toBe('undecoded-placeholder');
  });

  it('does not treat real text, self messages, or media messages as undecoded placeholders', () => {
    expect(isTransportUndecodedPlaceholder(normalizedMessage({ body: 'tudo ok?' }))).toBe(false);
    expect(isTransportUndecodedPlaceholder(normalizedMessage({ body: '[text]', fromMe: true }))).toBe(false);
    expect(isTransportUndecodedPlaceholder(normalizedMessage({ body: '[text]', hasMedia: true }))).toBe(false);
  });

  it('honors an explicit transport decode status', () => {
    expect(isTransportUndecodedPlaceholder(normalizedMessage({ body: 'placeholder recovered later', decodeStatus: 'undecoded-placeholder' }))).toBe(true);
  });

  it('identifies only content-free protocol events', () => {
    expect(isTransportEmptyProtocolMessage(normalizedMessage({ type: 'protocol', fromMe: true }))).toBe(true);
    expect(isTransportEmptyProtocolMessage(normalizedMessage({ type: 'protocol', body: '[protocol]' }))).toBe(true);
    expect(isTransportEmptyProtocolMessage(normalizedMessage({ type: 'protocol', body: 'group settings changed' }))).toBe(false);
    expect(isTransportEmptyProtocolMessage(normalizedMessage({ type: 'protocol', hasMedia: true }))).toBe(false);
    expect(isTransportEmptyProtocolMessage(normalizedMessage({
      type: 'protocol',
      reaction: {
        targetMessageId: 'target-1',
        emoji: '👍',
        removed: false
      }
    }))).toBe(false);
  });
});

function normalizedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'user@lid',
    senderWid: 'user@lid',
    fromMe: false,
    timestamp: new Date('2026-07-16T12:00:00.000Z'),
    type: 'chat',
    body: '',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}
