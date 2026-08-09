import { describe, expect, it } from 'vitest';
import {
  classifyChatArchiveRow,
  isChatArchiveRowVisible,
  type ChatArchiveVisibilityInput
} from '../src/platform/chatArchive';

describe('chat archive row visibility', () => {
  it.each([
    'protocol',
    'ProtocolMessage',
    'message_history_bundle',
    'e2e_notification',
    'ciphertext',
    'sender-key-distribution-message',
    'multi device sync',
    'deviceSentMessage',
    'app_state_sync_key_share'
  ])('hides the technical message type %s even when it carries a payload', (messageType) => {
    const archived = row({
      messageType,
      bodyText: 'provider diagnostics',
      payload: { kind: 'provider_debug' }
    });

    expect(classifyChatArchiveRow(archived)).toEqual({
      disposition: 'technical_hidden',
      reason: 'technical_message_type'
    });
    expect(isChatArchiveRowVisible(archived)).toBe(false);
  });

  it.each([
    ['message_deleted', 'This message was deleted'],
    ['revoked', '[message deleted]'],
    ['disappearing_messages', 'Disappearing messages were set to 7 days'],
    ['pinInChat', '[pin]'],
    ['reaction', '❤️'],
    ['unpin_message', '[unpin]']
  ])('retains the semantic system event %s', (messageType, bodyText) => {
    const archived = row({ messageType, bodyText });

    expect(classifyChatArchiveRow(archived)).toEqual({ disposition: 'semantic_system' });
    expect(isChatArchiveRowVisible(archived)).toBe(true);
  });

  it.each([
    ['unknown', '', 'empty_unknown'],
    ['unknown', '[unknown]', 'empty_unknown'],
    ['unknown', '[text]', 'empty_unknown'],
    ['unknown', '[request phone number]', 'unsupported_provider_object'],
    ['album', '', 'album_envelope'],
    ['album', '[album]', 'album_envelope'],
    ['album', '[media]', 'album_envelope'],
    ['poll', '', 'incomplete_structured_object'],
    ['poll', '[poll]', 'incomplete_structured_object'],
    ['poll_update', '[poll update]', 'object_update_shell'],
    ['poll_creation', '[poll]', 'incomplete_structured_object'],
    ['text', '', 'empty_text_shell'],
    ['extendedTextMessage', '', 'empty_text_shell'],
    ['location', '[location]', 'incomplete_structured_object']
  ] as const)(
    'hides an empty %s shell with reason %s',
    (messageType, bodyText, reason) => {
      const disposition = classifyChatArchiveRow(row({ messageType, bodyText }));

      expect(disposition).toEqual({
        disposition: reason === 'album_envelope' || reason === 'object_update_shell' || reason === 'empty_text_shell'
          ? 'technical_hidden'
          : 'unsupported_diagnostic',
        reason
      });
      expect(isChatArchiveRowVisible(row({ messageType, bodyText }))).toBe(false);
    }
  );

  it('retains incomplete poll creations when the archived question is usable', () => {
    expect(classifyChatArchiveRow(row({
      messageType: 'poll_creation',
      bodyText: 'Which beach should we visit?',
      objectView: { kind: 'unsupported' }
    }))).toEqual({ disposition: 'user_content' });
  });

  it('hides a poll update source row even when it carries structured payload', () => {
    const archived = row({
      messageType: 'poll_update',
      bodyText: 'Vote changed',
      payload: { kind: 'poll' }
    });

    expect(classifyChatArchiveRow(archived)).toEqual({
      disposition: 'technical_hidden',
      reason: 'object_update_shell'
    });
    expect(isChatArchiveRowVisible(archived)).toBe(false);
  });

  it('preserves a literal bracketed text message', () => {
    const archived = row({ messageType: 'text', bodyText: '[text]' });

    expect(classifyChatArchiveRow(archived)).toEqual({ disposition: 'user_content' });
    expect(isChatArchiveRowVisible(archived)).toBe(true);
  });

  it.each(['video', 'sticker'])('preserves an ordinary %s whose provider declared media', (messageType) => {
    const archived = row({ messageType, bodyText: '', hasMedia: true, media: [] });

    expect(classifyChatArchiveRow(archived)).toEqual({ disposition: 'user_content' });
    expect(isChatArchiveRowVisible(archived)).toBe(true);
  });

  it('preserves a bracketed media caption when no retained binary is available', () => {
    const archived = row({ messageType: 'video', bodyText: '[video]' });

    expect(classifyChatArchiveRow(archived)).toEqual({ disposition: 'user_content' });
    expect(isChatArchiveRowVisible(archived)).toBe(true);
  });

  it('uses a stored disposition and normalizes its detailed diagnostic type', () => {
    expect(classifyChatArchiveRow(row({
      messageType: 'chat',
      bodyText: 'would otherwise be visible',
      archiveDisposition: 'unsupported_diagnostic',
      archiveDiagnosticType: 'missing_payload:poll'
    }))).toEqual({
      disposition: 'unsupported_diagnostic',
      reason: 'incomplete_structured_object'
    });
  });

  it.each([
    row({ messageType: 'unknown', bodyText: '[unknown]', hasMedia: true }),
    row({ messageType: 'album', bodyText: '[album]', media: [{}] }),
    row({ messageType: 'poll', bodyText: '[poll]', payload: { kind: 'poll' } }),
    row({ messageType: 'poll_creation', bodyText: '[poll]', objectView: { kind: 'poll' } }),
    row({ messageType: 'location', bodyText: '[location]', payload: { kind: 'location' } })
  ])('retains media and normalized structured content', (archived) => {
    expect(classifyChatArchiveRow(archived)).toEqual({ disposition: 'user_content' });
    expect(isChatArchiveRowVisible(archived)).toBe(true);
  });
});

function row(overrides: Partial<ChatArchiveVisibilityInput> = {}): ChatArchiveVisibilityInput {
  return {
    messageType: 'chat',
    bodyText: 'Hello',
    hasMedia: false,
    ...overrides
  };
}
