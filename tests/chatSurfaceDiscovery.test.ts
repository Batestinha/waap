import { describe, expect, it, vi } from 'vitest';
import type { PrismaClient } from '@prisma/client';
import { chatToolContexts, discoverChatSurfaces, validateChatDraftInput } from '../src/platform/operatorConsole/chatSurfaceDiscovery';
import { chatComposerDraftResultSchema } from '../packages/plugin-sdk/src/operator-console-tools';

const runtime = { runtimeBindingId: 'bot', whatsAppAccountId: 'account' };
const group = { enrollmentStatus: 'ENROLLED', standsAside: false, displayName: 'Hiking',
  chatProfiles: [{ botProfileId: 'sub-profile' }], capabilitySnapshots: [{ botIsMember: true }] };

function fixture() {
  const installation = { pluginId: 'vendor.events', status: 'INSTALLED', trustLevel: 'VERIFIED', packageManifestJson: {
    schemaVersion: 1, pluginId: 'vendor.events', name: 'Events', kind: 'managed_group', description: 'Events',
    version: '1.2.3', coreApiRange: '^0.4.0', sdkVersion: '0.4.0', entrypoint: 'dist/index.js', messageNamespace: 'vendor.events',
    descriptionKey: 'vendor.events.description', commands: ['/vendor events'], cancellation: { workflows: [] }
  } };
  const db = {
    groupRegistry: { findUnique: vi.fn().mockResolvedValue(group) },
    unitChat: { findUnique: vi.fn().mockResolvedValue({ unitId: 'unit', unit: { rootChatId: 'parent@g.us', kind: 'COMMUNITY', name: 'Community' } }) },
    dismantledChat: { findUnique: vi.fn().mockResolvedValue(null) },
    botProfile: { findFirst: vi.fn().mockImplementation(({where}) => ({ parentProfileId: where.id === 'sub-profile' ? 'parent-profile' : null })) },
    pluginInstance: { findMany: vi.fn().mockResolvedValue([{ pluginId: installation.pluginId, botProfileId: 'parent-profile' }]) },
    pluginInstallation: { findMany: vi.fn().mockResolvedValue([installation]) }
  };
  return { db, api: db as unknown as PrismaClient, installation };
}
describe('chat plugin context', () => {
  it('reads inherited enablement but binds subgroup data to the owning unit', async () => {
    const { api } = fixture();
    const result = await discoverChatSurfaces(api, runtime, '123@g.us');
    expect(result.contexts).toMatchObject([{ target: 'group', profileId: 'sub-profile', domainId: 'unit', chatLabel: 'Hiking' }]);
    expect(result.plugins.map(plugin => plugin.manifest.pluginId)).toEqual(['vendor.events']);
  });

  it('excludes departed and dismantled chats and plugins being removed', async () => {
    const { api, db, installation } = fixture();
    db.groupRegistry.findUnique.mockResolvedValueOnce({ ...group, capabilitySnapshots: [{ botIsMember: false }] });
    expect(await chatToolContexts(api, runtime, '123@g.us')).toEqual([]);
    db.dismantledChat.findUnique.mockResolvedValueOnce({ chatId: '123@g.us' });
    expect(await chatToolContexts(api, runtime, '123@g.us')).toEqual([]);
    db.pluginInstallation.findMany.mockResolvedValueOnce([installation, { ...installation, status: 'REMOVING' }]);
    expect((await discoverChatSurfaces(api, runtime, '123@g.us')).plugins).toEqual([]);
  });

  it('omits empty optional fields before handing the input to a plugin', () => {
    const fields = {
      title: { type: 'string' as const, label: 'Title', required: true },
      place: { type: 'string' as const, label: 'Place', required: false },
      description: { type: 'string' as const, label: 'Description', required: false }
    };
    const result = validateChatDraftInput(fields, { title: 'Hike', place: '', description: '' });
    expect(result).toStrictEqual({ title: 'Hike' });
    expect(validateChatDraftInput(fields, { title: 'Hike', place: ' Lisbon ' })).toStrictEqual({ title: 'Hike', place: 'Lisbon' });
    expect(() => validateChatDraftInput(fields, { title: '', place: '' })).toThrow();
    expect(() => validateChatDraftInput(fields, { title: 'Hike', unexpected: '' })).toThrow();
  });

  it('validates supplied draft choices and refuses a draft with undeclared fields or bad dates', () => {
    const fields = { day: { type: 'enum' as const, label: 'Day', required: true, enum: [{ value: '1', label: 'Tomorrow' }] } };
    expect(validateChatDraftInput(fields, { day: '1' })).toEqual({ day: '1' });
    expect(() => validateChatDraftInput(fields, { day: '8' })).toThrow();
    expect(() => validateChatDraftInput(fields, { day: '1', unitId: 'another' })).toThrow();
    expect(chatComposerDraftResultSchema.safeParse({ draft: { kind: 'text', text: 'Ready', send: true } }).success).toBe(false);
    expect(chatComposerDraftResultSchema.safeParse({ draft: {
      kind: 'event', title: 'Hike', startsAt: '2027-01-03T12:00:00Z', endsAt: '2027-01-03T10:00:00Z'
    } }).success).toBe(false);
  });
});
