import { expect, it, vi } from 'vitest';
import { createPluginOperatorCapabilities } from '../../../src/platform/pluginRuntime/runtime/pluginOperatorCapabilities';
import { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../src/platform/transport/transportFileLoader';

function fixture() {
  const manifest = { pluginId: 'fixture.operator' } as never;
  const db = {
    unit: { findUnique: vi.fn(async ({ where }) => where.id === 'owned' ? { id: where.id } : null) },
    botProfile: { findFirst: vi.fn(async ({ where }: { where: { id: string; whatsAppAccountId: string } }) => where.id === 'owned' && where.whatsAppAccountId === 'account' ? { id: 'owned' } : null) },
    auditLog: { findMany: vi.fn(async () => []) }
  };
  const actions = { executeMany: vi.fn(async () => {}) };
  const archive = { exportChat: vi.fn(async () => ({})), exportChatSet: vi.fn(async () => ({})) };
  const transport = { unpair: vi.fn(), sendDocument: vi.fn(), getKnownContacts: vi.fn(), getUserProfileNames: vi.fn(),
    getGroupParticipants: vi.fn(), isKnownContact: vi.fn() };
  const canReadArchive = vi.fn(async (wid: string) => wid === 'recipient@lid');
  const capabilities = createPluginOperatorCapabilities({ db: db as never, accountId: 'account', manifest,
    scopeResolver: {
      resolveGroupScopes: async wid => wid === 'owned@g.us' ? [{ unitId: 'child', groupId: 'group-owned', groupWid: wid, managementMode: 'ASSIST' }] : [],
      resolveEffectiveUnitIds: async () => ['child', 'owned']
    }, archive: archive as never, canReadArchive, actions, transport, getCurrentBotIdentityId: () => 'bot-identity' });
  return { capabilities, db, actions, archive, manifest };
}

it('filters action history by the calling plugin and rejects foreign scopes before reading', async () => {
  const { capabilities, db } = fixture();
  await expect(capabilities.readExecutedActions({ unitId: 'foreign', actionType: 'contact.saveToAddressBook' })).rejects.toMatchObject({ statusCode: 404 });
  expect(db.auditLog.findMany).not.toHaveBeenCalled();
  await capabilities.readExecutedActions({ unitId: 'owned', actionType: 'contact.saveToAddressBook', pluginId: 'forged' } as never);
  expect(db.auditLog.findMany).toHaveBeenCalledWith(expect.objectContaining({ where: expect.objectContaining({
    unitId: 'owned', AND: expect.arrayContaining([{ targetJson: { path: ['pluginId'], equals: 'fixture.operator' } }])
  }) }));
});

it('uses the current covered group and calling manifest instead of forged ownership or management mode', async () => {
  const { capabilities, actions, manifest } = fixture();
  const request = { unitId: 'owned', actorIdentityId: 'actor', groupId: 'wrong', groupWid: 'owned@g.us', actions: [] };
  await expect(capabilities.executeActions(request)).rejects.toMatchObject({ statusCode: 403 });
  expect(actions.executeMany).not.toHaveBeenCalled();
  await capabilities.executeActions({ ...request, groupId: 'group-owned', pluginId: 'forged', manifest: {}, managementMode: 'MANAGE' } as never);
  expect(actions.executeMany).toHaveBeenCalledExactlyOnceWith({ ...request, groupId: 'group-owned', pluginId: 'fixture.operator', manifest, managementMode: 'ASSIST' });
  expect(capabilities.transport).not.toHaveProperty('unpair');
});

it('bounds operator exports to covered chats and host limits', async () => {
  const { capabilities, archive } = fixture();
  const request = { unitId: 'owned', chatId: 'foreign@g.us', actorWid: 'recipient@lid', format: 'html' as const };
  await expect(capabilities.archive.exportChatSet(request)).rejects.toMatchObject({ statusCode: 403 });
  expect(archive.exportChatSet).not.toHaveBeenCalled();
  await capabilities.archive.exportChatSet({ ...request, chatId: 'owned@g.us', maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1, skipAuthorization: false } as never);
  expect(archive.exportChatSet).toHaveBeenCalledWith(expect.objectContaining({ chatId: 'owned@g.us', actorWid: 'recipient@lid', maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES, skipAuthorization: false, unitId: 'owned' }));
  await expect(capabilities.archive.exportChatSet({ ...request, maxBytes: NaN })).rejects.toMatchObject({ statusCode: 400 });
});

it('rechecks the recipient and source before each file', async () => {
  const { capabilities } = fixture();
  await expect(capabilities.archive.assertRecipient!('owned', 'owned@g.us', 'recipient@lid')).resolves.toBeUndefined();
  await expect(capabilities.archive.assertRecipient!('owned', 'owned@g.us', 'former@lid')).rejects.toMatchObject({ statusCode: 403 });
  await expect(capabilities.archive.assertRecipient!('owned', 'elsewhere@g.us', 'recipient@lid')).rejects.toMatchObject({ statusCode: 403 });
});
