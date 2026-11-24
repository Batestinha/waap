import { describe, expect, it } from 'vitest';
import { chatArchiveWebRequestSchema } from '../src/platform/chatArchive/chatArchiveWebContracts';

const actor = { issuer: 'https://id.example/realms/topomare', subject: 'subject', topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' };
describe('archive browser boundary', () => {
  it('supports embedded views, explicit ordering, localized exports and opaque bookmarks', () => {
    const base = { schemaVersion: 1, actor, selection: { scopeId: 'scope' }, chatId: 'chat' };
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'view', order: 'asc', presentation: 'embedded', locale: 'pt-PT' })).toMatchObject({ order: 'asc', presentation: 'embedded' });
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'media-view', order: 'desc', presentation: 'embedded', locale: 'pt-PT' })).toMatchObject({ op: 'media-view', order: 'desc' });
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'view', includeMediaTotal: true })).toMatchObject({ includeMediaTotal: true });
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'locate-page', section: 'messages', page: 4,
      pageSize: 50, snapshot: '2026-10-01T00:00:00.000Z' })).toMatchObject({ op: 'locate-page', page: 4 });
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'view', order: 'sideways' }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'chats' }).success).toBe(true);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'export', format: 'html', locale: 'pt-PT' }).success).toBe(true);
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'message', messageId: 'msg', locale: 'pt-PT' })).toMatchObject({ locale: 'pt-PT' });
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'send-sticker', messageId: 'msg' }).op).toBe('send-sticker');
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'send-sticker-pack', messageId: 'msg' }).op).toBe('send-sticker-pack');
    expect(chatArchiveWebRequestSchema.parse({ ...base, op: 'send-sticker-pack', messageId: 'msg', mediaIds: ['one', 'two'] })).toMatchObject({ mediaIds: ['one', 'two'] });
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'send-sticker-pack', messageId: 'msg', mediaIds: [] }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'send-sticker-pack', messageId: 'msg', mediaIds: ['bad id'] }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'send-sticker', messageId: 'msg', deliveryChatId: 'alice@lid' }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, op: 'send-sticker-pack', messageId: 'msg', deliveryChatId: 'alice@lid' }).success).toBe(false);
  });
  it('requires a version and never accepts caller runtime, identity or authorization overrides', () => {
    const request = { schemaVersion: 1, actor, op: 'messages', selection: { scopeId: 'scope-one' }, chatId: 'opaque-chat' };
    expect(chatArchiveWebRequestSchema.safeParse(request).success).toBe(true);
    for (const extra of [{ runtimeBindingId: 'other' }, { skipAuthorization: true }, { includeExpired: true }, { accountId: 'other' }]) {
      expect(chatArchiveWebRequestSchema.safeParse({ ...request, ...extra }).success).toBe(false);
    }
    expect(chatArchiveWebRequestSchema.safeParse({ ...request, schemaVersion: undefined }).success).toBe(false);
  });
  it('bounds filters, requires exactly one selection and accepts no private chat address', () => {
    const base = { schemaVersion: 1, actor, op: 'messages', selection: { personal: true }, chatId: 'opaque-chat' };
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, pageSize: 101 }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, selection: { personal: true, scopeId: 'scope' } }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, chatId: '123@c.us' }).success).toBe(false);
    expect(chatArchiveWebRequestSchema.safeParse({ ...base, query: 'x'.repeat(301) }).success).toBe(false);
  });
});
