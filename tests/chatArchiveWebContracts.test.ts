import { describe, expect, it } from 'vitest';
import { chatArchiveWebRequestSchema } from '../src/platform/chatArchive/chatArchiveWebContracts';

const actor = { issuer: 'https://id.example/realms/topomare', subject: 'subject', topomareUserId: '2d6f9204-3713-4f98-8b7d-4d94762bde88' };
describe('archive browser boundary', () => {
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
