import { describe, expect, it, vi } from 'vitest';
import { PiwigoRuntimeActions } from '../src/runtime/accountRuntime/piwigoRuntimeActions';
import { MockTransportAdapter } from './support/transportTypes';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

describe('Piwigo runtime actions', () => {
  it('sends Piwigo auth codes to WhatsApp', async () => {
    const transport = new MockTransportAdapter();
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-1'])
    });

    await expect(actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@C.US',
      purpose: 'trusted_device',
      code: '123456',
      username: 'Ana',
      expiresInMinutes: 10,
      scopeId: 'scope-1',
      ip: '203.0.113.9',
      location: 'Portugal',
      deviceName: 'Portatil'
    })).resolves.toEqual({
      sent: true,
      whatsappJid: '351910000000@c.us',
      purpose: 'trusted_device'
    });

    expect(actions.handles('piwigo.authCode.send')).toBe(true);
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]).toMatchObject({
      chatId: '351910000000@c.us',
      kind: 'text'
    });
    const payload = transport.sentMessages[0]?.payload as { text: string };
    expect(payload.text).toContain('Piwigo code: 123456');
    expect(payload.text).toContain('trust this device');
    expect(payload.text).toContain('Account: Ana');
    expect(payload.text).toContain('Device: Portatil');
    expect(payload.text).toContain('Request: 203.0.113.9 / Portugal');
  });

  it('uses the scoped Piwigo translator for auth codes', async () => {
    const transport = new MockTransportAdapter();
    const translatorForIdentity = vi.fn(async (_wid: string, scopeId?: string | undefined) => (
      key: string,
      params: Record<string, unknown> = {}
    ) => {
      if (key === 'official.piwigo-gallery.authCode.header') return `Codigo ${params.code}`;
      if (key === 'official.piwigo-gallery.authCode.loginOtp') return `Entrar ${scopeId}`;
      if (key === 'official.piwigo-gallery.authCode.expires') return `Expira ${params.minutes}`;
      if (key === 'official.piwigo-gallery.authCode.ignore') return 'Ignora';
      return key;
    });
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-pt']),
      i18n: { translatorForIdentity }
    });

    await actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: '123456',
      expiresInMinutes: 7,
      scopeId: 'scope-pt'
    });

    expect(translatorForIdentity).toHaveBeenCalledWith('351910000000@c.us', 'scope-pt');
    const payload = transport.sentMessages[0]?.payload as { text: string };
    expect(payload.text).toContain('Codigo 123456');
    expect(payload.text).toContain('Entrar scope-pt');
    expect(payload.text).toContain('Expira 7');
  });

  it('rejects malformed Piwigo auth codes before sending', async () => {
    const transport = new MockTransportAdapter();
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-1'])
    });

    await expect(actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: 'abc123',
      scopeId: 'scope-1'
    })).rejects.toThrow();

    expect(transport.sentMessages).toHaveLength(0);
  });

  it('rejects Piwigo auth codes from stale scopes before sending', async () => {
    const transport = new MockTransportAdapter();
    const actions = new PiwigoRuntimeActions({
      transport,
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-current'])
    });

    await expect(actions.execute('piwigo.authCode.send', {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: '123456',
      scopeId: 'scope-stale'
    })).rejects.toThrow('Unknown Piwigo scope: scope-stale');

    expect(transport.sentMessages).toHaveLength(0);
  });

  it('stores and schedules Piwigo new-album announcements from the internal callback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    try {
      const store = new MemoryPluginDataStore();
      const queue = { add: vi.fn(async () => undefined) };
      const actions = new PiwigoRuntimeActions({
        transport: new MockTransportAdapter(),
        dataStore: store,
        db: piwigoRuntimeDb(['scope-1']),
        queue: queue as never,
        configForScope: async () => ({
          enabled: true,
          newAlbumAnnouncementsEnabled: true,
          announcementGroupWid: 'announcements@g.us',
          newAlbumAnnouncementDelayMinutes: 120
        }),
        groupBelongsToScope: async () => true
      });

      const payload = {
        eventId: 'upload-1',
        scopeId: 'scope-1',
        albumId: 42,
        albumName: 'Praia',
        siteLabel: 'topomare.de',
        userDisplayName: 'Diogo',
        observedAt: '2026-07-07T09:30:00.000Z',
        files: [{
          imageId: 100,
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      };

      const result = await actions.execute('piwigo.albumUploadObserved', payload);
      const duplicate = await actions.execute('piwigo.albumUploadObserved', payload);

      expect(result).toMatchObject({
        accepted: true,
        duplicate: false,
        announceAt: '2026-07-07T11:30:00.000Z'
      });
      expect(duplicate).toMatchObject({
        accepted: true,
        duplicate: true,
        announceAt: '2026-07-07T11:30:00.000Z'
      });
      expect(queue.add).toHaveBeenCalledTimes(1);
      expect(queue.add).toHaveBeenCalledWith(
        'plugin.job',
        expect.objectContaining({
          type: 'plugin.job',
          payload: expect.objectContaining({
            pluginId: 'official.piwigo-gallery',
            jobName: 'piwigo-gallery.announce-new-album',
            scopeId: 'scope-1',
            groupWid: 'announcements@g.us',
            payload: expect.objectContaining({ announcementId: expect.any(String) })
          })
        }),
        expect.objectContaining({ delay: 90 * 60 * 1000 })
      );
      expect(store.values()).toEqual(expect.arrayContaining([
        expect.objectContaining({
          status: 'pending',
          albumName: 'Praia',
          announceAt: '2026-07-07T11:30:00.000Z'
        })
      ]));
    } finally {
      vi.useRealTimers();
    }
  });

  it('defaults Piwigo new-album announcements to the scoped community announcement group', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    vi.stubEnv('RUNTIME_BINDING_ID', 'docker-local');
    try {
      const queue = { add: vi.fn(async () => undefined) };
      const db = {
        scope: {
          findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
            where.id === 'scope-1' ? { id: 'scope-1' } : null)
        },
        groupRegistry: {
          findFirst: vi.fn(async (input: { where: Record<string, unknown> }) => {
            if ('communityPolicy' in input.where) {
              return { chatId: 'community@g.us' };
            }
            return { chatId: 'announcements@g.us' };
          })
        }
      };
      const actions = new PiwigoRuntimeActions({
        transport: new MockTransportAdapter(),
        dataStore: new MemoryPluginDataStore(),
        db: db as never,
        queue: queue as never,
        configForScope: async () => ({
          enabled: true,
          newAlbumAnnouncementsEnabled: true,
          announcementGroupWid: '',
          newAlbumAnnouncementDelayMinutes: 120
        }),
        groupBelongsToScope: async (_scopeId, groupWid) => groupWid === 'announcements@g.us'
      });

      await expect(actions.execute('piwigo.albumUploadObserved', {
        eventId: 'upload-1',
        scopeId: 'scope-1',
        albumName: 'Praia',
        siteLabel: 'topomare.de',
        userDisplayName: 'Diogo',
        observedAt: '2026-07-07T09:30:00.000Z',
        files: [{
          imageId: 100,
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      })).resolves.toMatchObject({
        accepted: true,
        duplicate: false
      });

      expect(queue.add).toHaveBeenCalledWith(
        'plugin.job',
        expect.objectContaining({
          payload: expect.objectContaining({
            groupWid: 'announcements@g.us'
          })
        }),
        expect.any(Object)
      );
    } finally {
      vi.useRealTimers();
      vi.unstubAllEnvs();
    }
  });

  it('ignores Piwigo new-album callbacks when announcements are disabled for the scope', async () => {
    const queue = { add: vi.fn(async () => undefined) };
    const actions = new PiwigoRuntimeActions({
      transport: new MockTransportAdapter(),
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-1']),
      queue: queue as never,
      configForScope: async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: false,
        announcementGroupWid: 'announcements@g.us'
      })
    });

    await expect(actions.execute('piwigo.albumUploadObserved', {
      eventId: 'upload-1',
      scopeId: 'scope-1',
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      files: [{
        imageId: 100,
        filename: 'photo.jpg',
        mimeType: 'image/jpeg'
      }]
    })).resolves.toMatchObject({
      accepted: false,
      duplicate: false,
      reason: expect.stringContaining('disabled')
    });

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects Piwigo new-album callbacks when the announcement group is outside the scope', async () => {
    const queue = { add: vi.fn(async () => undefined) };
    const actions = new PiwigoRuntimeActions({
      transport: new MockTransportAdapter(),
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-1']),
      queue: queue as never,
      configForScope: async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'other@g.us'
      }),
      groupBelongsToScope: async () => false
    });

    await expect(actions.execute('piwigo.albumUploadObserved', {
      eventId: 'upload-1',
      scopeId: 'scope-1',
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      files: [{
        imageId: 100,
        filename: 'photo.jpg',
        mimeType: 'image/jpeg'
      }]
    })).resolves.toMatchObject({
      accepted: false,
      duplicate: false,
      reason: expect.stringContaining('scope')
    });

    expect(queue.add).not.toHaveBeenCalled();
  });

  it('rejects Piwigo new-album callbacks from stale scopes before enqueueing', async () => {
    const queue = { add: vi.fn(async () => undefined) };
    const actions = new PiwigoRuntimeActions({
      transport: new MockTransportAdapter(),
      dataStore: new MemoryPluginDataStore(),
      db: piwigoRuntimeDb(['scope-current']),
      queue: queue as never,
      configForScope: async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }),
      groupBelongsToScope: async () => true
    });

    await expect(actions.execute('piwigo.albumUploadObserved', {
      eventId: 'upload-1',
      scopeId: 'scope-stale',
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      files: [{
        imageId: 100,
        filename: 'photo.jpg',
        mimeType: 'image/jpeg'
      }]
    })).rejects.toThrow('Unknown Piwigo scope: scope-stale');

    expect(queue.add).not.toHaveBeenCalled();
  });
});

function piwigoRuntimeDb(scopeIds: string[]) {
  const scopes = new Set(scopeIds);
  return {
    scope: {
      findFirst: vi.fn(async ({ where }: { where: { id: string } }) =>
        scopes.has(where.id) ? { id: where.id } : null)
    }
  } as never;
}
