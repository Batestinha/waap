import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { I18nService } from '../src/platform/i18n';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginAction } from '../src/platform/pluginRuntime/runtime/pluginActionTypes';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginJobEvent, PluginMessageEvent } from '../src/platform/pluginRuntime/types';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';
import { formatWhatsappLinkRequestMessage } from '../src/plugins/official/piwigo-gallery/externalActions';
import {
  parsePiwigoGalleryConfig,
  PIWIGO_GALLERY_UNLIMITED_FILE_BYTES,
  renderPiwigoAlbumAnnouncementTemplate,
  resolvePiwigoUploadMaxBytes
} from '../src/plugins/official/piwigo-gallery/config';
import { selectLinkedPrivateGalleryScope } from '../src/plugins/official/piwigo-gallery/commands';
import { linkChoiceCountForScopes, type ConfiguredPiwigoGalleryScope } from '../src/plugins/official/piwigo-gallery/eligibility';
import { piwigoGalleryPlugin } from '../src/plugins/official/piwigo-gallery';
import { createPiwigoGalleryHooks } from '../src/plugins/official/piwigo-gallery/hooks';
import {
  PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_FINALIZE_JOB,
  PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB,
  piwigoGalleryDatabases
} from '../src/plugins/official/piwigo-gallery/manifest';
import { piwigoGalleryMessages } from '../src/plugins/official/piwigo-gallery/messages';
import { PiwigoGalleryClient } from '../src/plugins/official/piwigo-gallery/piwigoClient';
import {
  claimBatchFinalization,
  clearActiveBatch,
  createBatch,
  deleteLinkRequest,
  galleryDatabase,
  getActiveBatch,
  getAlbumAnnouncement,
  getBatch,
  getDraft,
  getLinkRequestForIdentity,
  resolveGalleryConnection,
  saveAlbumAnnouncement,
  saveLinkRequest,
  type GalleryUploadBatch
} from '../src/plugins/official/piwigo-gallery/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

let databaseRoot: string;
let databases: PluginDatabaseRegistry;
let galleryDb: PluginDatabase;
const TEST_ACTOR_IDENTITY_ID = 'identity-diogo';

describe('Piwigo gallery scoped contract', () => {
  beforeEach(async () => {
    databaseRoot = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-contract-'));
    const options = {
      rootDir: databaseRoot,
      whatsAppAccountId: 'account-1',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('src/plugins/official/piwigo-gallery')
    };
    await migratePluginDatabases(options);
    databases = createPluginDatabaseRegistry(options);
    galleryDb = galleryDatabase(databases);
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    databases.closeAll();
    await rm(databaseRoot, { recursive: true, force: true });
  });

  it('does not fall back to a global gallery connection record', async () => {
    const store = new MemoryPluginDataStore();
    await store.set('gallery.connection', {
      piwigoBaseUrl: 'https://stale.example',
      botSecret: 'stale-secret'
    });

    await expect(resolveGalleryConnection(store)).resolves.toBeUndefined();
  });

  it('uses deployment defaults and ignores stale scoped connection fields', async () => {
    const store = new MemoryPluginDataStore();
    const config = parsePiwigoGalleryConfig({
      enabled: true,
      piwigoBaseUrl: 'https://stale.example',
      botSecret: 'stale-secret'
    });

    expect(config).not.toHaveProperty('piwigoBaseUrl');
    expect(config).not.toHaveProperty('botSecret');
    await expect(resolveGalleryConnection(store, config, 'http://piwigo-gallery/', 'deployment-secret')).resolves.toEqual({
      piwigoBaseUrl: 'http://piwigo-gallery',
      botSecret: 'deployment-secret'
    });
  });

  it('treats zero as no configured upload limit', () => {
    expect(parsePiwigoGalleryConfig({ enabled: true }).maxFileBytes).toBe(0);
    expect(resolvePiwigoUploadMaxBytes(0, 0)).toBe(PIWIGO_GALLERY_UNLIMITED_FILE_BYTES);
    expect(resolvePiwigoUploadMaxBytes(0, 512 * 1024 * 1024)).toBe(512 * 1024 * 1024);
    expect(resolvePiwigoUploadMaxBytes(64 * 1024 * 1024, 0)).toBe(64 * 1024 * 1024);
  });

  it('validates and renders operator-authored album announcement templates', () => {
    const config = parsePiwigoGalleryConfig({
      newAlbumAnnouncementTemplate: 'Novo álbum {album} em {site}, por {user}.'
    });
    expect(renderPiwigoAlbumAnnouncementTemplate(config.newAlbumAnnouncementTemplate, {
      album: 'Praia',
      site: 'topomare.de',
      user: 'Diogo'
    })).toBe('Novo álbum Praia em topomare.de, por Diogo.');
    expect(() => parsePiwigoGalleryConfig({
      newAlbumAnnouncementTemplate: 'Album {unknown}'
    })).toThrow('unknown announcement template variable {unknown}');
  });

  it('uses the WABP Piwigo webservice namespace', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      return new Response(JSON.stringify({
        stat: 'ok',
        result: method === 'wabp.piwigo.calendar.publish'
          ? {
              scope_id: 'scope-1',
              calendar_id: 'events',
              label: 'Events',
              subscription_url: 'https://gallery.example/plugins/local_event_calendar/feed.php?token=calendar-token',
              calendar_url: 'https://gallery.example/index.php?/calendar',
              updated_on: '2026-07-12 12:00:00'
            }
          : {
              extensions: ['jpg'],
              max_file_size: 0
            }
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    });
    await expect(client.acceptedTypes()).resolves.toEqual({ extensions: ['jpg'], max_file_size: 0 });
    await expect(client.publishCalendar({
      scopeId: 'scope-1',
      calendarId: 'events',
      label: 'Events',
      icsBody: 'BEGIN:VCALENDAR\r\nEND:VCALENDAR\r\n'
    })).resolves.toMatchObject({
      scope_id: 'scope-1',
      calendar_id: 'events',
      subscription_url: expect.stringContaining('token=')
    });

    expect(fetchMock).toHaveBeenCalledWith(
      'https://gallery.example/ws.php?format=json&method=wabp.piwigo.media.acceptedTypes',
      expect.objectContaining({ method: 'POST' })
    );
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gallery.example/ws.php?format=json&method=wabp.piwigo.calendar.publish',
      expect.objectContaining({ method: 'POST' })
    );
    const publishInit = fetchMock.mock.calls.find(([url]) => String(url).includes('wabp.piwigo.calendar.publish'))?.[1] as RequestInit | undefined;
    const publishBody = publishInit?.body as URLSearchParams;
    expect(publishBody.get('scope_id')).toBe('scope-1');
    expect(publishBody.get('calendar_id')).toBe('events');
    expect(publishBody.get('ics_body')).toContain('BEGIN:VCALENDAR');
  });

  it('rejects upload idempotency keys outside the strict server contract before sending', () => {
    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'http://piwigo-gallery',
      botSecret: 'secret'
    });
    const upload = (idempotencyKey: string) => client.uploadForJid({
      idempotencyKey,
      whatsappJid: '351928338869@c.us',
      scopeId: 'scope-1',
      onde: 'Sintra',
      quando: '2026-08-03',
      withUserIds: [4],
      albumSource: { kind: 'manual' },
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('photo')
    });

    expect(() => upload('too-short')).toThrow();
    expect(() => upload(`invalid key ${'x'.repeat(16)}`)).toThrow();
    expect(() => upload('x'.repeat(129))).toThrow();
  });

  it('sends event album identity and revision only for event-backed uploads', async () => {
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => piwigoOk({
      image_id: 42,
      category_id: 7,
      category_label: 'Cordas em Portugal dos Pequeninos'
    }));
    vi.stubGlobal('fetch', fetchMock);
    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'http://piwigo-gallery',
      botSecret: 'secret'
    });

    await client.uploadForJid({
      idempotencyKey: 'event-upload-key-0000000000000001',
      whatsappJid: '351928338869@c.us',
      scopeId: 'scope-1',
      onde: 'Portugal dos Pequenitos',
      quando: '02-08-2026',
      withUserIds: [4],
      albumSource: {
        kind: 'community-event',
        eventId: 'event-1',
        revision: 'a'.repeat(64),
        title: 'Cordas em Portugal dos Pequeninos',
        startsAt: '2026-08-02T08:30:00.000Z',
        localDate: '2026-08-02',
        localTime: '09:30',
        timezone: 'Europe/Lisbon',
        place: 'Portugal dos Pequenitos',
        eventStatus: 'completed'
      },
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('photo')
    });

    const init = fetchMock.mock.calls[0]?.[1] as RequestInit | undefined;
    expect(requestBodyParam(init, 'source_kind')).toBe('community-event');
    expect(requestBodyParam(init, 'source_ref')).toBe('event-1');
    expect(requestBodyParam(init, 'source_revision')).toBe('a'.repeat(64));
    expect(requestBodyParam(init, 'source_label')).toBe('Cordas em Portugal dos Pequeninos');
  });

  it('accepts successful Piwigo JSON envelopes even when Piwigo sends an HTTP 401 status', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: {
        extensions: ['jpg']
      }
    }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient({
      piwigoBaseUrl: 'https://gallery.example',
      botSecret: 'secret'
    });

    await expect(client.acceptedTypes()).resolves.toEqual({ extensions: ['jpg'] });
  });

  it('indexes pending link requests by stable identity', async () => {
    saveLinkRequest(galleryDb, {
      requestId: 'request-1',
      requestToken: 'abc123',
      identityId: TEST_ACTOR_IDENTITY_ID,
      whatsappJid: '351910000000@c.us',
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Family' }],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      expiresAt: new Date('2026-07-06T12:10:00.000Z').toISOString()
    });

    expect(getLinkRequestForIdentity(galleryDb, TEST_ACTOR_IDENTITY_ID)).toMatchObject({
      requestToken: 'abc123',
      siteLabel: 'topomare.de',
      whatsappJid: '351910000000@c.us'
    });

    deleteLinkRequest(galleryDb, 'abc123');
    expect(getLinkRequestForIdentity(galleryDb, TEST_ACTOR_IDENTITY_ID)).toBeUndefined();
  });

  it('replaces a pending link request for the same stable identity without alias indexes', async () => {
    saveLinkRequest(galleryDb, {
      requestId: 'request-1',
      requestToken: 'first123',
      identityId: TEST_ACTOR_IDENTITY_ID,
      whatsappJid: '118000000000000@lid',
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Family' }],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      expiresAt: new Date('2026-07-06T12:10:00.000Z').toISOString()
    });
    saveLinkRequest(galleryDb, {
      requestId: 'request-2',
      requestToken: 'second123',
      identityId: TEST_ACTOR_IDENTITY_ID,
      whatsappJid: '351910000000@c.us',
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-1', label: 'Family' }],
      createdAt: new Date('2026-07-06T12:01:00.000Z').toISOString(),
      expiresAt: new Date('2026-07-06T12:11:00.000Z').toISOString()
    });

    expect(getLinkRequestForIdentity(galleryDb, TEST_ACTOR_IDENTITY_ID)).toMatchObject({
      requestToken: 'second123',
      whatsappJid: '351910000000@c.us'
    });
  });

  it('uses the pending request scope translator for tokenless accept replies', async () => {
    const store = new MemoryPluginDataStore();
    saveLinkRequest(galleryDb, {
      requestId: 'request-1',
      requestToken: 'accept123',
      identityId: TEST_ACTOR_IDENTITY_ID,
      whatsappJid: '351910000000@c.us',
      siteLabel: 'topomare.de',
      linkChoiceCount: 1,
      scopeOptions: [{ scopeId: 'scope-pt', label: 'Familia' }],
      createdAt: new Date().toISOString(),
      expiresAt: new Date(Date.now() + 600_000).toISOString()
    });
    const translatorForIdentity = vi.fn(async (_identityId: string, scopeId?: string | undefined) => (
      key: string,
      params: Record<string, unknown> = {}
    ) => {
      if (key === 'official.piwigo-gallery.linkConfirmed') return `Ligacao ${scopeId}: ${params.username}`;
      if (key === 'official.piwigo-gallery.failed') return `Falha ${scopeId}: ${params.reason}`;
      return piwigoGalleryMessages[key]?.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? '')) ?? key;
    });
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: { register: vi.fn(), registerPromptHandler: vi.fn() } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: {
        getDefaultLocale: () => 'en',
        translator: () => translatePiwigoMessage,
        translatorForIdentity
      } as never,
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });
    vi.stubGlobal('fetch', vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: { status: 'approved', username: 'Diogo Batista' }
    }))));

    const result = await routePiwigoCommand(router, '/accept', {
      chatId: '351910000000@c.us',
      senderWid: '351910000000@c.us',
      authorWid: '351910000000@c.us',
      context: 'private'
    });

    expect(translatorForIdentity).toHaveBeenCalledWith(TEST_ACTOR_IDENTITY_ID, 'scope-pt');
    expect(translatorForIdentity.mock.calls.every(([identityId]) => identityId === TEST_ACTOR_IDENTITY_ID)).toBe(true);
    expect(result.response).toMatchObject({ kind: 'text', text: 'Ligacao scope-pt: Diogo Batista' });
  });

  it('keeps private gallery setup and finalization handler-scoped without physical group selection', () => {
    const router = new CommandRouter(
      { authorize: vi.fn() } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {} as never,
      flowEngine: { register: vi.fn(), registerPromptHandler: vi.fn() } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: new MemoryPluginDataStore(),
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });

    const commands = router.listCommands();
    const galleryUpload = commands.find((command) => command.namespace === 'gallery' && command.subcommand === 'upload');
    const sendGallery = commands.find((command) => command.namespace === 'send' && command.subcommand === 'gallery');
    const standaloneUpload = commands.find((command) => command.namespace === 'upload' && command.subcommand === '*');
    const loginGallery = commands.find((command) => command.namespace === 'login' && command.subcommand === 'gallery');

    expect(galleryUpload?.metadata).toMatchObject({
      invocation: 'either',
      conversation: 'same_chat',
      privateScopeAuthorization: 'handler',
      targets: [{ kind: 'scope' }]
    });
    expect(galleryUpload?.metadata.privateManagedTarget).toBeUndefined();
    expect(sendGallery).toBeUndefined();
    expect(standaloneUpload).toBeUndefined();
    expect(loginGallery).toBeUndefined();
  });

  it('starts uploads with the Piwigo-linked WhatsApp alias when the sender is a LID', async () => {
    const store = new MemoryPluginDataStore();
    const startFlow = vi.fn(async (input: {
      initialPromptTranslator?: ((key: string) => string) | undefined;
      onSessionCreated?: ((session: { id: string }) => void | Promise<void>) | undefined;
    }) => {
      await input.onSessionCreated?.({ id: 'flow-1' });
      return { flowSessionId: 'flow-1' };
    });
    const registerPromptHandler = vi.fn();
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: {
        register: vi.fn(),
        startPrivateContinuation: startFlow,
        registerPromptHandler
      } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.media.people') {
        expect(requestBodyParam(init, 'whatsapp_jid')).toBe('351928338869@c.us');
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk({ people: [{ id: 4, label: 'Diogo Batista' }] });
      }
      if (method === 'wabp.piwigo.media.acceptedTypes') {
        return piwigoOk({ extensions: ['jpg'], max_file_size: 1000 });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: '118000720031768@lid',
      senderWid: '118000720031768@lid',
      authorWid: '118000720031768@lid',
      senderDisplayName: 'Diogo Batista',
      context: 'private'
    }, ['118000720031768@lid', '351928338869@c.us']);

    expect(result.response).toEqual({ kind: 'none' });
    expect(getDraft(galleryDb, 'scope-1', 'flow-1')).toMatchObject({
      chatId: 'group@g.us',
      collectionChatId: '118000720031768@lid',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: '351928338869@c.us',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us'
    });
    expect(startFlow).toHaveBeenCalledWith(expect.objectContaining({
      recipientWid: '118000720031768@lid',
      scopeId: 'scope-1',
      startStepId: 'onde',
      initialPromptTranslator: expect.any(Function),
      onSessionCreated: expect.any(Function),
      onSessionStartFailed: expect.any(Function),
      originMessage: expect.objectContaining({
        chatId: '118000720031768@lid',
        context: 'private'
      })
    }));
    expect(startFlow.mock.calls[0]?.[0].initialPromptTranslator?.('core.flow.startHelp'))
      .toBe('To leave this guided setup before it finishes, send /cancel.');
    expect(startFlow).toHaveBeenCalledOnce();
    expect(registerPromptHandler).toHaveBeenCalledOnce();
  });

  it('starts group-invoked uploads in the actor private chat', async () => {
    const store = new MemoryPluginDataStore();
    const startFlow = vi.fn(async (input: {
      onSessionCreated?: ((session: { id: string }) => void | Promise<void>) | undefined;
    }) => {
      await input.onSessionCreated?.({ id: 'flow-1' });
      return { flowSessionId: 'flow-1' };
    });
    const registerPromptHandler = vi.fn();
    const eventCandidate = {
      eventId: 'event-1',
      revision: 'a'.repeat(64),
      title: 'Cordas em Portugal dos Pequeninos',
      startsAt: '2026-08-02T08:30:00.000Z',
      localDate: '2026-08-02',
      localTime: '09:30',
      timezone: 'Europe/Lisbon',
      place: 'Portugal dos Pequenitos',
      eventStatus: 'completed'
    } as const;
    const serviceCall = vi.fn(async () => ({
      generatedAt: '2026-08-03T09:00:00.000Z',
      candidates: [eventCandidate]
    }));
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: {
        register: vi.fn(),
        startPrivateContinuation: startFlow,
        registerPromptHandler
      } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined),
      services: { call: serviceCall as never },
      catalog: {
        listManifests: vi.fn(() => []),
        enabledFor: vi.fn(async () => true),
        configFor: vi.fn(async () => ({ enabled: true }))
      },
      getGroupMetadataSnapshot: vi.fn(async (chatId: string) => ({
        chatId,
        displayName: 'Target group',
        metadataKeys: ['subject'],
        source: 'whatsmeow.GetGroupInfo' as const
      }))
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.media.people') {
        expect(requestBodyParam(init, 'whatsapp_jid')).toBe('351928338869@c.us');
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk({ people: [{ id: 4, label: 'Diogo Batista' }] });
      }
      if (method === 'wabp.piwigo.media.acceptedTypes') {
        return piwigoOk({ extensions: ['jpg'], max_file_size: 1000 });
      }
      if (method === 'wabp.piwigo.status') {
        return piwigoOk({
          ok: true,
          plugin: 'piwigo-wabp-integration',
          capabilities: { event_album_source_v1: true }
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: 'group@g.us',
      senderWid: '118000720031768@lid',
      authorWid: '118000720031768@lid',
      senderDisplayName: 'Diogo Batista',
      context: 'group'
    }, ['118000720031768@lid', '351928338869@c.us']);

    expect(result.response).toMatchObject({
      kind: 'text',
      text: translatePiwigoMessage('official.piwigo-gallery.uploadStartedPrivate', { target: 'Target group' })
    });
    expect(getDraft(galleryDb, 'scope-1', 'flow-1')).toMatchObject({
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: '351928338869@c.us',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us'
    });
    expect(startFlow).toHaveBeenCalledWith(expect.objectContaining({
      recipientWid: '118000720031768@lid',
      scopeId: 'scope-1',
      startStepId: 'source',
      initialData: expect.objectContaining({
        gallery: expect.objectContaining({
          eventCandidates: [expect.objectContaining(eventCandidate)]
        })
      }),
      onSessionCreated: expect.any(Function),
      onSessionStartFailed: expect.any(Function),
      privateDeliveryFallback: {
        chatId: 'group@g.us',
        mentionedWids: ['351928338869@c.us'],
        quotedMessageId: 'msg-1'
      },
      originMessage: expect.objectContaining({
        chatId: 'group@g.us',
        senderWid: '118000720031768@lid',
        authorWid: '118000720031768@lid'
      })
    }));
    expect(startFlow).toHaveBeenCalledOnce();
    expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: 'official.community-events.album-source.v1',
      method: 'listCandidates',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    }));
    expect(registerPromptHandler).toHaveBeenCalledOnce();
  });

  it('directs unlinked upload users to account setup instead of starting an upload', async () => {
    const store = new MemoryPluginDataStore();
    const startFlow = vi.fn(async () => ({ flowSessionId: 'flow-1' }));
    const registerPromptHandler = vi.fn();
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: {
        register: vi.fn(),
        startPrivateContinuation: startFlow,
        registerPromptHandler
      } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({
        enabled: true,
        accountCreationLabel: 'topomare.de',
        accountProfileUrl: 'https://gallery.example/profile.php'
      }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });
    const fetchMock = vi.fn(async (url: string) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.media.people') {
        return piwigoFail('WhatsApp account is not linked for this Piwigo scope', 404);
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: '351928338869@c.us',
      senderWid: '351928338869@c.us',
      authorWid: '351928338869@c.us',
      senderDisplayName: 'Diogo Batista',
      context: 'private'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: translatePiwigoMessage('official.piwigo-gallery.accountRequiredWithProfileUrl', {
        accountLabel: 'topomare.de',
        profileUrl: 'https://gallery.example/profile.php'
      })
    });
    expect(startFlow).not.toHaveBeenCalled();
    expect(registerPromptHandler).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledOnce();
  });

  it('downloads Piwigo files through a scoped gallery command', async () => {
    const store = new MemoryPluginDataStore();
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.({
      router,
      permissions: {} as never,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      flowEngine: { register: vi.fn(), registerPromptHandler: vi.fn() } as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      configFor: async () => ({ enabled: true }),
      enabledFor: async () => true,
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    });
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.media.people') {
        expect(requestBodyParam(init, 'whatsapp_jid')).toBe('351928338869@c.us');
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk({ people: [{ id: 4, label: 'Diogo Batista' }] });
      }
      if (method === 'wabp.piwigo.media.downloadForBot') {
        expect(requestBodyParam(init, 'image_id')).toBe('123');
        expect(requestBodyParam(init, 'whatsapp_jid')).toBe('351928338869@c.us');
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk({
          filename: 'download.jpg',
          mime_type: 'image/jpeg',
          content_base64: Buffer.from('downloaded-image').toString('base64')
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await routePiwigoCommand(router, '/gallery download image 123', {
      chatId: 'group@g.us',
      senderWid: '118000720031768@lid',
      authorWid: '118000720031768@lid',
      senderDisplayName: 'Diogo Batista',
      context: 'group'
    }, ['118000720031768@lid', '351928338869@c.us']);

    expect(result.response).toBeUndefined();
    expect(result.pluginActions).toEqual([{
      type: 'message.sendDocument',
      chatId: 'group@g.us',
      quotedMessageId: 'msg-1',
      file: {
        filename: 'download.jpg',
        mimeType: 'image/jpeg',
        buffer: Buffer.from('downloaded-image')
      }
    }]);
  });

  it('indexes active upload batches under the authoritative actor identity', async () => {
    const batch: GalleryUploadBatch & { actorIdentityId: string } = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us',
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      autoFinalizeAt: new Date('2026-07-06T12:30:00.000Z').toISOString()
    };

    createBatch(galleryDb, batch);

    expect(getActiveBatch(galleryDb, 'scope-1', 'group@g.us', TEST_ACTOR_IDENTITY_ID))
      .toMatchObject({ id: 'batch-1', groupWid: 'group@g.us', deadlineGeneration: 1 });
    expect(getActiveBatch(galleryDb, 'scope-1', 'group@g.us', '351928338869@c.us'))
      .toBeUndefined();
    clearActiveBatch(galleryDb, batch);
    expect(getActiveBatch(galleryDb, 'scope-1', 'group@g.us', TEST_ACTOR_IDENTITY_ID))
      .toBeUndefined();
  });

  it('routes and accepts the first private document in the active private collection inbox', async () => {
    const privateChatId = '351928338869@c.us';
    const now = new Date();
    createBatch(galleryDb, {
      id: 'batch-private-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: privateChatId,
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: privateChatId,
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [],
      createdAt: now.toISOString(),
      updatedAt: now.toISOString(),
      autoFinalizeAt: new Date(now.getTime() + 30 * 60_000).toISOString()
    });
    const hooks = createPiwigoMessageHooks({
      mediaStore: {
        stageMessage: vi.fn(async () => ({
          ok: true,
          media: {
            id: 'media-private-1',
            pluginId: PIWIGO_GALLERY_PLUGIN_ID,
            messageId: 'private-document-1',
            filename: 'original.jpg',
            mimeType: 'image/jpeg',
            extension: 'jpg',
            sizeBytes: 10,
            sha256: 'private-document-1',
            createdAt: now.toISOString()
          }
        })),
        read: vi.fn(),
        delete: vi.fn(async () => undefined)
      }
    });

    await expect(hooks.resolvePrivateMessageRoute?.({
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      chatId: privateChatId,
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      receivedAt: now
    })).resolves.toEqual({
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    });
    await expect(hooks.resolvePrivateMessageRoute?.({
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      chatId: privateChatId,
      actorIdentityId: 'identity-other',
      receivedAt: now
    })).resolves.toBeUndefined();

    const actions = await hooks.onMessage?.(piwigoMediaEvent('private-document-1', 'document', {
      chatId: privateChatId,
      authorWid: privateChatId,
      senderWid: privateChatId,
      timestamp: now,
      mediaMimeType: 'image/jpeg',
      context: 'private'
    }));

    expect(getBatch(galleryDb, 'scope-1', 'batch-private-1')).toMatchObject({
      status: 'collecting',
      collectionChatId: privateChatId,
      deadlineGeneration: 2,
      files: [expect.objectContaining({ messageId: 'private-document-1', status: 'staged' })]
    });
    expect(actions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        type: 'message.sendText',
        chatId: privateChatId,
        quotedMessageId: 'private-document-1',
        text: expect.stringContaining('Document added (1 total)')
      }),
      expect.objectContaining({
        type: 'plugin.enqueueJob',
        jobName: PIWIGO_GALLERY_FINALIZE_JOB,
        scopeId: 'scope-1',
        payload: { batchId: 'batch-private-1', deadlineGeneration: 2 }
      })
    ]));
  });

  it('finalizes a private collection with /gallery upload without requiring a physical group target', async () => {
    const privateChatId = '351928338869@c.us';
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-private-upload',
      collectionChatId: privateChatId,
      files: [{
        mediaId: 'media-private-upload',
        messageId: 'document-private-upload',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        status: 'staged'
      }]
    }));
    const enqueuePluginJob = vi.fn(async () => undefined);
    const explainPermission = vi.fn(async () => ({ allowed: true }));
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      enqueuePluginJob,
      explainPermission
    }));

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: privateChatId,
      senderWid: privateChatId,
      authorWid: privateChatId,
      context: 'private'
    }, ['118000720031768@lid', privateChatId]);

    expect(result.response).toBeUndefined();
    expect(getBatch(galleryDb, 'scope-1', 'batch-private-upload')).toMatchObject({
      status: 'collecting',
      collectionChatId: privateChatId,
      groupWid: 'group@g.us',
      deadlineGeneration: 2
    });
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      currentManagedGroupMembershipMode: 'effective_scope'
    }));
    expect(result.pluginActions).toEqual([
      expect.objectContaining({
        type: 'message.sendText',
        chatId: privateChatId,
        text: piwigoGalleryMessages['official.piwigo-gallery.finalizeQueued'],
        idempotencyKey: 'piwigo-gallery:upload-request:msg-1'
      }),
      expect.objectContaining({
        type: 'plugin.enqueueJob',
        jobName: PIWIGO_GALLERY_FINALIZE_JOB,
        scopeId: 'scope-1',
        payload: {
          batchId: 'batch-private-upload',
          deadlineGeneration: 2,
          forced: true
        },
        abortBatchOnFailure: true
      })
    ]);
    expect(enqueuePluginJob).not.toHaveBeenCalled();

    const repeated = await routePiwigoCommand(router, '/gallery upload', {
      chatId: privateChatId,
      senderWid: privateChatId,
      authorWid: privateChatId,
      context: 'private'
    }, ['118000720031768@lid', privateChatId]);

    expect(repeated.response).toEqual({
      kind: 'text',
      text: piwigoGalleryMessages['official.piwigo-gallery.finalizeAlreadyQueued']
    });
    expect(repeated.pluginActions).toBeUndefined();
    expect(getBatch(galleryDb, 'scope-1', 'batch-private-upload')).toMatchObject({
      status: 'collecting',
      deadlineGeneration: 2
    });
  });

  it('reports a finalizing gallery upload without enqueueing another job', async () => {
    const privateChatId = '351928338869@c.us';
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-private-finalizing',
      collectionChatId: privateChatId,
      files: [{
        mediaId: 'media-private-finalizing',
        messageId: 'document-private-finalizing',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        status: 'staged'
      }]
    }));
    expect(claimBatchFinalization(galleryDb, {
      scopeId: 'scope-1',
      batchId: 'batch-private-finalizing',
      deadlineGeneration: 1,
      claimId: 'worker-1',
      claimedAt: '2026-07-06T12:01:00.000Z',
      claimExpiresAt: '2026-07-06T12:06:00.000Z',
      forced: true
    })).toMatchObject({ kind: 'claimed' });
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      explainPermission: vi.fn(async () => ({ allowed: true }))
    }));

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: privateChatId,
      senderWid: privateChatId,
      authorWid: privateChatId,
      context: 'private'
    }, ['118000720031768@lid', privateChatId]);

    expect(result.response).toEqual({
      kind: 'text',
      text: piwigoGalleryMessages['official.piwigo-gallery.finalizeInProgress']
    });
    expect(result.pluginActions).toBeUndefined();
    expect(getBatch(galleryDb, 'scope-1', 'batch-private-finalizing')).toMatchObject({
      status: 'finalizing',
      deadlineGeneration: 1,
      finalizationClaimId: 'worker-1'
    });
  });

  it('fails closed when an active group upload belongs to another scope', async () => {
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-other-scope',
      scopeId: 'scope-2',
      groupId: 'group-2',
      collectionChatId: 'group@g.us'
    }));
    const startPrivateContinuation = vi.fn();
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      flowEngine: {
        register: vi.fn(),
        registerPromptHandler: vi.fn(),
        startPrivateContinuation
      }
    }));

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: 'group@g.us',
      senderWid: '351928338869@c.us',
      authorWid: '351928338869@c.us',
      context: 'group'
    }, ['118000720031768@lid', '351928338869@c.us']);

    expect(result.response).toEqual({
      kind: 'text',
      text: piwigoGalleryMessages['official.piwigo-gallery.uploadScopeMismatch']
    });
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.upload.scope-mismatch'
    }));
    expect(startPrivateContinuation).not.toHaveBeenCalled();
    expect(getBatch(galleryDb, 'scope-2', 'batch-other-scope')).toMatchObject({
      status: 'collecting',
      deadlineGeneration: 1
    });
  });

  it('fails closed when active upload lookup finds conflicting scope claims', async () => {
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-conflict-1',
      scopeId: 'scope-1',
      groupId: 'group-1',
      collectionChatId: 'group@g.us'
    }));
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-conflict-2',
      scopeId: 'scope-2',
      groupId: 'group-2',
      collectionChatId: 'group@g.us'
    }));
    const startPrivateContinuation = vi.fn();
    const router = new CommandRouter(
      {
        authorize: vi.fn(async () => ({
          allowed: true,
          scopeId: 'scope-1',
          groupId: 'group-1',
          groupWid: 'group@g.us',
          managementMode: 'MANAGE'
        }))
      } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      flowEngine: {
        register: vi.fn(),
        registerPromptHandler: vi.fn(),
        startPrivateContinuation
      }
    }));

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: 'group@g.us',
      senderWid: '351928338869@c.us',
      authorWid: '351928338869@c.us',
      context: 'group'
    }, ['118000720031768@lid', '351928338869@c.us']);

    expect(result.response).toEqual({
      kind: 'text',
      text: piwigoGalleryMessages['official.piwigo-gallery.uploadStateUnavailable']
    });
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.upload.state-lookup-failed',
      metadataJson: expect.objectContaining({ stage: 'active-batch-lookup' })
    }));
    expect(startPrivateContinuation).not.toHaveBeenCalled();
  });

  it('does not register the removed gallery upload command paths', async () => {
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router));

    const legacySend = await routePiwigoCommand(router, ['/send', 'gallery'].join(' '), {
      context: 'group'
    });
    const legacyUpload = await routePiwigoCommand(router, `/${'upload'}`, {
      context: 'group'
    });

    expect(legacySend.handled).toBe(false);
    expect(legacyUpload.handled).toBe(false);
  });

  it('cancels an active private collection even when the generic cancel route has no scope', async () => {
    const privateChatId = '351928338869@c.us';
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-private-cancel',
      collectionChatId: privateChatId,
      files: [{
        mediaId: 'media-private-cancel',
        messageId: 'document-private-cancel',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        status: 'staged'
      }]
    }));
    const deleteMedia = vi.fn(async () => undefined);
    const explainPermission = vi.fn(async () => ({ allowed: true }));
    const context = piwigoCommandRuntimeContext(new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    ), {
      explainPermission,
      mediaStore: {
        stageMessage: vi.fn(),
        read: vi.fn(),
        delete: deleteMedia
      }
    });
    const cancellation = piwigoGalleryPlugin.registerCancellations?.(context)
      ?.find((registration) => registration.workflowId === 'gallery-upload-batch');
    const message = {
      id: 'cancel-private-1',
      chatId: privateChatId,
      authorWid: privateChatId,
      senderWid: privateChatId,
      fromMe: false,
      timestamp: new Date('2026-07-06T12:02:00.000Z'),
      type: 'chat',
      body: '/cancel',
      hasMedia: false,
      links: [],
      mentions: [],
      context: 'private'
    } satisfies NormalizedMessage;

    const result = await cancellation?.cancel({
      message,
      actor: {
        wid: privateChatId,
        identityAddress: piwigoTestIdentityAddress(
          privateChatId,
          ['118000720031768@lid', privateChatId],
          privateChatId
        ),
        fromMe: false
      },
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      actorWid: privateChatId,
      scopeIds: [],
      cancelledFlows: []
    });

    expect(result).toEqual({
      workflowId: 'gallery-upload-batch',
      cancelled: true,
      text: piwigoGalleryMessages['official.piwigo-gallery.cancelled']
    });
    expect(getBatch(galleryDb, 'scope-1', 'batch-private-cancel')).toMatchObject({
      status: 'cancelled',
      collectionChatId: privateChatId,
      groupWid: 'group@g.us'
    });
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      currentManagedGroupMembershipMode: 'effective_scope'
    }));
    expect(deleteMedia).toHaveBeenCalledWith('media-private-cancel');
  });

  it('delivers private collection terminal notifications to the collection inbox', async () => {
    const privateChatId = '351928338869@c.us';
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-private-expired',
      collectionChatId: privateChatId,
      files: [],
      autoFinalizeAt: '2000-01-01T00:00:00.000Z'
    }));
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onPluginJob?.({
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      receivedAt: new Date('2026-07-06T12:30:00.000Z'),
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      payload: { batchId: 'batch-private-expired', deadlineGeneration: 1 },
      runAt: new Date('2026-07-06T12:30:00.000Z')
    });

    expect(getBatch(galleryDb, 'scope-1', 'batch-private-expired')).toMatchObject({
      status: 'expired',
      collectionChatId: privateChatId,
      groupWid: 'group@g.us'
    });
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: privateChatId,
      requiredRemoteChatId: privateChatId,
      idempotencyKey: 'gallery-batch-terminal:scope-1:batch-private-expired'
    }));
    expect(actions).not.toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      chatId: 'group@g.us'
    }));
  });

  it('enqueues a delayed document hint when an album media dump is observed', async () => {
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onMessage?.(piwigoMediaEvent('album-message-1', 'album'));

    expect(actions).toEqual([{
      type: 'plugin.enqueueJob',
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      jobName: PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB,
      scopeId: 'scope-1',
      runAt: new Date('2026-07-06T12:01:05.000Z'),
      payload: {
        chatId: 'group@g.us',
        messageId: 'album-message-1',
        actorIdentityId: TEST_ACTOR_IDENTITY_ID
      },
      dedupeKey: `${PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB}:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}:album-message-1`
    }]);
  });

  it('does not enqueue a media dump hint when the authoritative identity id is unavailable', async () => {
    const hooks = createPiwigoMessageHooks();
    const event = piwigoMediaEvent('album-message-without-identity', 'album');

    const actions = await hooks.onMessage?.({
      ...event,
      actorIdentityId: ''
    });

    expect(actions).toBeUndefined();
  });

  it('quote-replies with the localized document hint when the delayed album media dump job runs', async () => {
    const hooks = createPiwigoMessageHooks({
      i18n: piwigoTestI18n((key, params) => {
        if (key === 'official.piwigo-gallery.mediaDumpDocumentsHint') {
          return 'Dica editada via catalogo';
        }
        return translatePiwigoMessage(key, params);
      })
    });

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-1'));

    expect(actions).toEqual([{
      type: 'message.sendText',
      chatId: 'group@g.us',
      quotedMessageId: 'album-message-1',
      text: 'Dica editada via catalogo'
    }]);
  });

  it('rejects legacy alias-only media dump hint jobs', async () => {
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('legacy-album-message', {
      actorIdentityId: undefined,
      actorWid: '118000720031768@lid',
      actorAliases: ['118000720031768@lid', '351928338869@c.us']
    }));

    expect(actions).toEqual([{
      type: 'audit.record',
      action: 'piwigo-gallery.media-dump-hint.skipped',
      metadataJson: { reason: 'invalid payload' }
    }]);
  });

  it('keys media dump reminder cooldowns by durable identity rather than canonical wid', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId);
    const hooks = createPiwigoMessageHooks({ ephemeralStore });

    const first = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-1', {
      actorWid: '351900000001@c.us'
    }));
    const sameIdentityNewCanonicalWid = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-2'));
    const differentIdentity = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-3', {
      actorIdentityId: 'identity-other'
    }));

    expect(first).toEqual([expect.objectContaining({
      type: 'message.sendText',
      quotedMessageId: 'album-message-1'
    })]);
    expect(sameIdentityNewCanonicalWid).toBeUndefined();
    expect(differentIdentity).toEqual([expect.objectContaining({
      type: 'message.sendText',
      quotedMessageId: 'album-message-3'
    })]);
    await expect(ephemeralStore.get(
      `media-dump-reminder:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}`
    )).resolves.toMatchObject({ messageId: 'album-message-1' });
  });

  it('enqueues a delayed document hint for album wrappers without downloadable media', async () => {
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onMessage?.(piwigoMediaEvent('album-message-1', 'album', { hasMedia: false }));

    expect(actions).toEqual([{
      type: 'plugin.enqueueJob',
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      jobName: PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB,
      scopeId: 'scope-1',
      runAt: new Date('2026-07-06T12:01:05.000Z'),
      payload: {
        chatId: 'group@g.us',
        messageId: 'album-message-1',
        actorIdentityId: TEST_ACTOR_IDENTITY_ID
      },
      dedupeKey: `${PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB}:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}:album-message-1`
    }]);
  });

  it('ignores bot-sent media dumps defensively', async () => {
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onMessage?.(piwigoMediaEvent('bot-album-message-1', 'album', {
      authorWid: 'bot@c.us',
      senderWid: 'bot@c.us',
      fromMe: true,
      hasMedia: true
    }));

    expect(actions).toBeUndefined();
  });

  it('uses configured media dump hint text when the delayed album media dump job runs', async () => {
    const hooks = createPiwigoMessageHooks({
      config: {
        enabled: true,
        mediaDumpDocumentsHint: 'Send these as documents and I will upload them.'
      }
    });

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-1'));

    expect(actions).toEqual([{
      type: 'message.sendText',
      chatId: 'group@g.us',
      quotedMessageId: 'album-message-1',
      text: 'Send these as documents and I will upload them.'
    }]);
  });

  it('does not send media dump hints for repeated image and video media', async () => {
    const hooks = createPiwigoMessageHooks();

    const first = await hooks.onMessage?.(piwigoMediaEvent('media-message-1', 'image'));
    const second = await hooks.onMessage?.(piwigoMediaEvent('media-message-2', 'video'));
    const third = await hooks.onMessage?.(piwigoMediaEvent('media-message-3', 'image'));

    expect(first).toBeUndefined();
    expect(second).toBeUndefined();
    expect(third).toBeUndefined();
  });

  it('uses a single-file document reminder for active upload media sent outside documents', async () => {
    const store = new MemoryPluginDataStore();
    const batch: GalleryUploadBatch & { actorIdentityId: string } = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us',
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      autoFinalizeAt: new Date('2026-07-06T12:30:00.000Z').toISOString()
    };
    createBatch(galleryDb, batch);
    const stageMessage = vi.fn();
    const hooks = createPiwigoMessageHooks({
      dataStore: store,
      mediaStore: {
        stageMessage,
        read: vi.fn(),
        delete: vi.fn()
      }
    });

    const actions = await hooks.onMessage?.(piwigoMediaEvent('media-message-1', 'image'));

    expect(actions).toEqual([expect.objectContaining({
      type: 'message.sendText',
      quotedMessageId: 'media-message-1',
      text: piwigoGalleryMessages['official.piwigo-gallery.sendAsDocument']
    })]);
    expect(stageMessage).not.toHaveBeenCalled();
  });

  it('uploads staged files with the matched Piwigo link JID', async () => {
    const store = new MemoryPluginDataStore();
    createBatch(galleryDb, {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us',
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [{
        mediaId: 'media-1',
        messageId: 'message-1',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        status: 'staged'
      }],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      autoFinalizeAt: new Date('2026-07-06T12:30:00.000Z').toISOString()
    });
    const uploadWids: string[] = [];
    const uploadKeys: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.status') {
        return piwigoOk({
          ok: true,
          plugin: 'wabp-piwigo',
          capabilities: { upload_idempotency: true }
        });
      }
      if (method === 'wabp.piwigo.media.uploadForJid') {
        uploadWids.push(requestBodyParam(init, 'whatsapp_jid') ?? '');
        uploadKeys.push(requestBodyParam(init, 'idempotency_key') ?? '');
        return piwigoOk({
          image_id: 42,
          category_id: 7,
          category_label: 'Praia',
          url: 'https://gallery.example/picture/42'
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));

    const hooks = createPiwigoGalleryHooks({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      mediaStore: {
        read: vi.fn(async () => ({
          media: {
            id: 'media-1',
            pluginId: piwigoGalleryPlugin.manifest.pluginId,
            messageId: 'message-1',
            filename: 'photo.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 10,
            sha256: 'sha',
            createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString()
          },
          buffer: Buffer.from('image')
        })),
        delete: vi.fn(async () => undefined),
        stageMessage: vi.fn()
      },
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      configFor: vi.fn(async () => ({ enabled: true })),
      enabledFor: vi.fn(async () => true),
      ...piwigoIdentityRuntime()
    } as never);

    const actions = await hooks.onPluginJob?.({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      scopeId: 'scope-1',
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      payload: { batchId: 'batch-1', deadlineGeneration: 1, forced: true },
      runAt: new Date('2026-07-06T12:01:00.000Z'),
      receivedAt: new Date('2026-07-06T12:01:00.000Z')
    });

    expect(uploadWids).toEqual(['351928338869@c.us']);
    expect(uploadKeys).toEqual([expect.stringMatching(/^[A-Za-z0-9][A-Za-z0-9._:-]{15,127}$/)]);
    expect(getBatch(galleryDb, 'scope-1', 'batch-1')?.files[0]?.uploadAttemptId).toBe(uploadKeys[0]);
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: expect.stringContaining('Gallery upload complete')
    }));
  });

  it('records an HTTP 413 per file, continues the batch, and reports the partial result', async () => {
    const store = new MemoryPluginDataStore();
    createBatch(galleryDb, {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us',
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [
        {
          mediaId: 'media-1',
          messageId: 'message-1',
          filename: 'too-large.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
          status: 'staged'
        },
        {
          mediaId: 'media-2',
          messageId: 'message-2',
          filename: 'accepted.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 10,
          status: 'staged'
        }
      ],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      autoFinalizeAt: new Date('2026-07-06T12:30:00.000Z').toISOString()
    });
    const deleteMedia = vi.fn(async () => undefined);
    let uploads = 0;
    vi.stubGlobal('fetch', vi.fn(async (url: string) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.status') {
        return piwigoOk({
          ok: true,
          plugin: 'wabp-piwigo',
          capabilities: { upload_idempotency: true }
        });
      }
      if (method === 'wabp.piwigo.media.uploadForJid') {
        uploads += 1;
        if (uploads === 1) {
          return new Response('<html>Request Entity Too Large</html>', { status: 413 });
        }
        return piwigoOk({
          image_id: 42,
          category_id: 7,
          category_label: 'Praia',
          url: 'https://gallery.example/picture/42'
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const hooks = createPiwigoGalleryHooks({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      mediaStore: {
        read: vi.fn(async (mediaId: string) => ({
          media: {
            id: mediaId,
            pluginId: piwigoGalleryPlugin.manifest.pluginId,
            messageId: mediaId === 'media-1' ? 'message-1' : 'message-2',
            filename: mediaId === 'media-1' ? 'too-large.jpg' : 'accepted.jpg',
            mimeType: 'image/jpeg',
            sizeBytes: 10,
            sha256: 'sha',
            createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString()
          },
          buffer: Buffer.from('image')
        })),
        delete: deleteMedia,
        stageMessage: vi.fn()
      },
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      configFor: vi.fn(async () => ({ enabled: true })),
      enabledFor: vi.fn(async () => true),
      ...piwigoIdentityRuntime()
    } as never);

    const actions = await hooks.onPluginJob?.({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      scopeId: 'scope-1',
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      payload: { batchId: 'batch-1', deadlineGeneration: 1, forced: true },
      runAt: new Date('2026-07-06T12:01:00.000Z'),
      receivedAt: new Date('2026-07-06T12:01:00.000Z')
    });
    const saved = getBatch(galleryDb, 'scope-1', 'batch-1');

    expect(saved).toMatchObject({
      status: 'failed',
      files: [
        expect.objectContaining({
          status: 'failed',
          mediaId: 'media-1',
          failureCode: 'too-large',
          uploadLastError: expect.stringContaining('HTTP 413'),
          failedAt: expect.any(String),
          cleanupCompletedAt: expect.any(String)
        }),
        expect.objectContaining({
          status: 'uploaded',
          mediaId: 'media-2',
          imageId: 42,
          cleanupCompletedAt: expect.any(String)
        })
      ]
    });
    expect(uploads).toBe(2);
    expect(deleteMedia).toHaveBeenCalledWith('media-1');
    expect(deleteMedia).toHaveBeenCalledWith('media-2');
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'message.sendText',
      text: translatePiwigoMessage('official.piwigo-gallery.completedWithFailures', {
        uploaded: '1',
        total: '2',
        failed: '1',
        failedFiles: 'too-large.jpg'
      })
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.finalize.partial',
      metadataJson: expect.objectContaining({
        uploaded: 1,
        failed: [expect.objectContaining({ filename: 'too-large.jpg', failureCode: 'too-large' })]
      })
    }));
  });

  it('announces new Piwigo albums as an ordered WhatsApp media burst', async () => {
    const store = new MemoryPluginDataStore();
    saveAlbumAnnouncement(galleryDb, {
      id: 'announcement-1',
      dedupeKey: 'upload-1:7',
      scopeId: 'scope-1',
      albumId: '7',
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo Batista',
      observedAt: '2026-07-06T12:00:00.000Z',
      announceAt: '2026-07-06T14:00:00.000Z',
      status: 'pending',
      files: [
        { imageId: 1, sha256: sha256Text('media-1'), filename: 'first.jpg', mimeType: 'image/jpeg' },
        { imageId: 2, sha256: sha256Text('media-2'), filename: 'first.mp4', mimeType: 'video/mp4' },
        { imageId: 3, sha256: sha256Text('media-3'), filename: 'second.jpg', mimeType: 'image/jpeg' },
        { imageId: 4, sha256: sha256Text('media-4'), filename: 'second.mp4', mimeType: 'video/mp4' },
        { imageId: 5, sha256: sha256Text('media-5'), filename: 'third.mp4', mimeType: 'video/mp4' },
        { imageId: 6, sha256: sha256Text('media-6'), filename: 'third.jpg', mimeType: 'image/jpeg' }
      ]
    });
    const downloadedImageIds: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'wabp.piwigo.media.downloadForAnnouncement') {
        const imageId = requestBodyParam(init, 'image_id') ?? '';
        downloadedImageIds.push(imageId);
        const ext = imageId === '2' || imageId === '4' ? 'mp4' : 'jpg';
        const content = `media-${imageId}`;
        expect(requestBodyParam(init, 'expected_sha256')).toBe(sha256Text(content));
        return piwigoOk({
          filename: `media-${imageId}.${ext}`,
          mime_type: ext === 'mp4' ? 'video/mp4' : 'image/jpeg',
          content_base64: Buffer.from(content).toString('base64'),
          sha256: sha256Text(content)
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const hooks = createPiwigoGalleryHooks({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: {
        PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
        PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
      } as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n((key, params = {}) => key === 'official.piwigo-gallery.albumAnnouncementCaption'
        ? `Novo álbum ${params.album} adicionado a ${params.site} por ${params.user}.`
        : translatePiwigoMessage(key, params)),
      configFor: vi.fn(async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      })),
      enabledFor: vi.fn(async () => true)
    } as never);

    let actions = await hooks.onPluginJob?.({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'announcements@g.us',
      jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      payload: { announcementId: 'announcement-1' },
      runAt: new Date('2026-07-06T14:00:00.000Z'),
      receivedAt: new Date('2026-07-06T14:00:00.000Z')
    });
    const mediaActions: Array<Extract<PluginAction, { type: 'message.sendMedia' }>> = [];
    let initialRecovery: PluginAction | undefined;
    while (actions?.some((action) => action.type === 'message.sendMedia')) {
      initialRecovery ??= actions[0];
      const media = actions.find((action) => action.type === 'message.sendMedia');
      if (media?.type === 'message.sendMedia') mediaActions.push(media);
      const completion = actions.find((action) =>
        action.type === 'plugin.enqueueJob' &&
        typeof action.payload === 'object' &&
        action.payload !== null &&
        'phase' in action.payload
      );
      expect(completion).toMatchObject({
        type: 'plugin.enqueueJob',
        abortBatchOnFailure: true,
        payload: { announcementId: 'announcement-1', phase: 'file-delivered' }
      });
      actions = await hooks.onPluginJob?.({
        pluginId: piwigoGalleryPlugin.manifest.pluginId,
        scopeId: 'scope-1',
        groupWid: 'announcements@g.us',
        jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
        payload: completion?.type === 'plugin.enqueueJob' ? completion.payload : undefined,
        runAt: new Date(),
        receivedAt: new Date()
      });
    }
    const saved = getAlbumAnnouncement(galleryDb, 'scope-1', 'announcement-1');

    expect(downloadedImageIds).toEqual(['1', '2', '3', '4', '6']);
    expect(mediaActions).toHaveLength(5);
    expect(mediaActions[0]).toMatchObject({
      type: 'message.sendMedia',
      chatId: 'announcements@g.us',
      caption: 'Novo álbum Praia adicionado a topomare.de por Diogo Batista.',
      waitUntilMsgSent: true,
      abortBatchOnFailure: true,
      idempotencyKey: 'album-announcement:scope-1:announcement-1:file:0',
      file: { filename: 'media-1.jpg', mimeType: 'image/jpeg', buffer: Buffer.from('media-1') }
    });
    expect(mediaActions.slice(1).every((action) => !('caption' in action))).toBe(true);
    expect(mediaActions.map((action) => action.file.filename)).toEqual([
      'media-1.jpg',
      'media-2.mp4',
      'media-3.jpg',
      'media-4.mp4',
      'media-6.jpg'
    ]);
    expect(mediaActions.map((action) => action.idempotencyKey)).toEqual([
      'album-announcement:scope-1:announcement-1:file:0',
      'album-announcement:scope-1:announcement-1:file:1',
      'album-announcement:scope-1:announcement-1:file:2',
      'album-announcement:scope-1:announcement-1:file:3',
      'album-announcement:scope-1:announcement-1:file:5'
    ]);
    expect(initialRecovery).toMatchObject({
      type: 'plugin.enqueueJob',
      abortBatchOnFailure: true,
      payload: { announcementId: 'announcement-1', recoveryClaimId: expect.any(String) }
    });
    expect(saved).toMatchObject({
      status: 'announced',
      announcedAt: expect.any(String),
      files: expect.arrayContaining([
        expect.objectContaining({ position: 0, deliveryStatus: 'delivered' }),
        expect.objectContaining({ position: 5, deliveryStatus: 'delivered' })
      ])
    });
  });

  it('preserves concurrent document appends for the same active batch', async () => {
    const store = new MemoryPluginDataStore();
    const batch: GalleryUploadBatch & { actorIdentityId: string } = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      piwigoLinkedWid: '351928338869@c.us',
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [],
      createdAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      updatedAt: new Date('2026-07-06T12:00:00.000Z').toISOString(),
      autoFinalizeAt: new Date('2026-07-06T12:30:00.000Z').toISOString()
    };
    createBatch(galleryDb, batch);
    const hooks = createPiwigoGalleryHooks({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: {} as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      mediaStore: {
        stageMessage: vi.fn(async (messageId: string) => {
          if (messageId === 'message-a') {
            await new Promise((resolve) => setTimeout(resolve, 10));
          }
          return {
            ok: true,
            media: {
              id: messageId === 'message-a'
                ? '00000000-0000-4000-8000-00000000000a'
                : '00000000-0000-4000-8000-00000000000b',
              pluginId: piwigoGalleryPlugin.manifest.pluginId,
              messageId,
              filename: `${messageId}.jpg`,
              mimeType: 'image/jpeg',
              extension: 'jpg',
              sizeBytes: 10,
              sha256: messageId,
              createdAt: new Date('2026-07-06T12:01:00.000Z').toISOString()
            }
          };
        }),
        read: vi.fn(),
        delete: vi.fn(async () => undefined)
      },
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      configFor: vi.fn(async () => ({ enabled: true })),
      enabledFor: vi.fn(async () => true)
    } as never);

    const results = await Promise.all([
      hooks.onMessage?.(piwigoDocumentEvent('message-a')),
      hooks.onMessage?.(piwigoDocumentEvent('message-b'))
    ]);
    const saved = getBatch(galleryDb, 'scope-1', 'batch-1');
    const allActions = results.flatMap((actions) => actions ?? []);

    expect(saved?.files.map((file) => file.messageId).sort()).toEqual(['message-a', 'message-b']);
    expect(saved).toMatchObject({
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      deadlineGeneration: 3,
      version: 3
    });
    expect(allActions
      .filter((action) => action.type === 'message.sendText')
      .map((action) => action.text))
      .toEqual(expect.arrayContaining([
        expect.stringContaining('Document added (1 total)'),
        expect.stringContaining('Document added (2 total)')
      ]));
    expect(allActions
      .filter((action) => action.type === 'plugin.enqueueJob')
      .map((action) => ({ payload: action.payload, dedupeKey: action.dedupeKey })))
      .toEqual(expect.arrayContaining([
        {
          payload: { batchId: 'batch-1', deadlineGeneration: 2 },
          dedupeKey: `${PIWIGO_GALLERY_FINALIZE_JOB}:batch-1:2`
        },
        {
          payload: { batchId: 'batch-1', deadlineGeneration: 3 },
          dedupeKey: `${PIWIGO_GALLERY_FINALIZE_JOB}:batch-1:3`
        }
      ]));
  });

  it('removes newly staged media when SQLite rejects the durable file append', async () => {
    createBatch(galleryDb, {
      id: 'batch-append-failure',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      actorLabel: 'Diogo Batista',
      albumSource: { kind: 'manual' },
      onde: 'Praia',
      quando: '06-07-2026',
      withUserIds: [4],
      acceptedExtensions: ['jpg'],
      maxFileBytes: 1000,
      autoFinalizeMinutes: 30,
      files: [],
      createdAt: '2026-07-06T12:00:00.000Z',
      updatedAt: '2026-07-06T12:00:00.000Z',
      autoFinalizeAt: '2026-07-06T12:30:00.000Z'
    });
    galleryDb.exec(`
      CREATE TRIGGER gallery_upload_batch_files_force_failure
      BEFORE INSERT ON gallery_upload_batch_files
      BEGIN
        SELECT RAISE(ABORT, 'forced append failure');
      END;
    `);
    const deleteMedia = vi.fn(async () => undefined);
    const hooks = createPiwigoMessageHooks({
      mediaStore: {
        stageMessage: vi.fn(async () => ({
          ok: true,
          media: {
            id: 'media-orphan-candidate',
            pluginId: piwigoGalleryPlugin.manifest.pluginId,
            messageId: 'message-append-failure',
            filename: 'photo.jpg',
            mimeType: 'image/jpeg',
            extension: 'jpg',
            sizeBytes: 10,
            sha256: 'sha',
            createdAt: '2026-07-06T12:01:00.000Z'
          }
        })),
        read: vi.fn(),
        delete: deleteMedia
      }
    });

    await expect(hooks.onMessage?.(piwigoDocumentEvent('message-append-failure')))
      .rejects.toThrow('forced append failure');
    expect(deleteMedia).toHaveBeenCalledOnce();
    expect(deleteMedia).toHaveBeenCalledWith('media-orphan-candidate');
    expect(getBatch(galleryDb, 'scope-1', 'batch-append-failure')).toMatchObject({ files: [] });
  });

  it('counts child groups under one community as a single link choice', () => {
    const scope = (groupWid: string, linkChoiceKey: string): ConfiguredPiwigoGalleryScope => ({
      scopeId: 'community-scope',
      groupId: groupWid,
      groupWid,
      linkChoiceKey,
      label: groupWid,
      config: parsePiwigoGalleryConfig({ enabled: true }),
      connection: {
        piwigoBaseUrl: 'http://piwigo-gallery',
        botSecret: 'secret'
      }
    });

    expect(linkChoiceCountForScopes([
      scope('child-a@g.us', 'community@g.us'),
      scope('child-b@g.us', 'community@g.us')
    ])).toBe(1);
    expect(linkChoiceCountForScopes([
      scope('child-a@g.us', 'community-a@g.us'),
      scope('child-b@g.us', 'community-b@g.us')
    ])).toBe(2);
  });

  it('collapses physical groups by scope and auto-selects the sole Piwigo-linked gallery', async () => {
    const candidate = (
      scopeId: string,
      groupWid: string,
      label: string,
      managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE' = 'MANAGE'
    ): ConfiguredPiwigoGalleryScope => ({
      scopeId,
      groupId: groupWid,
      groupWid,
      managementMode,
      linkChoiceKey: groupWid,
      scopeLabel: scopeId === 'scope-topo' ? 'Topo & Maré' : 'Testing',
      label,
      config: parsePiwigoGalleryConfig({ enabled: true }),
      connection: { piwigoBaseUrl: 'http://piwigo-gallery', botSecret: 'secret' }
    });
    const people = vi.fn(async (scope: ConfiguredPiwigoGalleryScope) =>
      scope.scopeId === 'scope-topo'
        ? {
            whatsappJid: '351928338869@c.us',
            peopleResult: { people: [{ id: 4, label: 'Diogo Batista' }] }
          }
        : undefined
    );

    const selection = await selectLinkedPrivateGalleryScope([
      candidate('scope-topo', 'announcements@g.us', 'Announcements', 'OBSERVE'),
      candidate('scope-topo', 'cordas@g.us', 'Cordas', 'MANAGE'),
      candidate('scope-testing', 'testing@g.us', 'Testing')
    ], {
      authorize: vi.fn(async () => true),
      people
    });

    expect(selection).toMatchObject({
      kind: 'resolved',
      candidate: {
        scopeId: 'scope-topo',
        groupWid: 'cordas@g.us',
        scopeLabel: 'Topo & Maré'
      },
      actor: { whatsappJid: '351928338869@c.us' }
    });
    expect(people.mock.calls.map(([scope]) => scope.scopeId)).toEqual(['scope-topo', 'scope-testing']);
  });

  it('formats tokenless WhatsApp link prompts with scope guidance only when needed', () => {
    const t = (key: string, params: Record<string, unknown> = {}) => (
      piwigoGalleryMessages[key] ?? key
    ).replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));

    expect(formatWhatsappLinkRequestMessage(t, 'Diogo', 'topomare.de', 1)).toBe(
      "Request to link this WhatsApp account to topomare.de account 'Diogo'. Reply /accept or /refuse."
    );
    expect(formatWhatsappLinkRequestMessage(t, 'Diogo', 'topomare.de', 2)).toBe(
      "Request to link this WhatsApp account to topomare.de account 'Diogo'. Reply /accept or /refuse. After accepting, go back to topomare.de to choose the group associated with this link."
    );
  });
});

function privateUploadBatch(
  patch: Partial<GalleryUploadBatch> = {}
): GalleryUploadBatch & { actorIdentityId: string } {
  const privateChatId = '351928338869@c.us';
  return {
    id: 'batch-private',
    status: 'collecting',
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    chatId: 'group@g.us',
    collectionChatId: privateChatId,
    actorWid: '118000720031768@lid',
    actorIdentityId: TEST_ACTOR_IDENTITY_ID,
    piwigoLinkedWid: privateChatId,
    actorLabel: 'Diogo Batista',
    albumSource: { kind: 'manual' },
    onde: 'Praia',
    quando: '06-07-2026',
    withUserIds: [4],
    acceptedExtensions: ['jpg'],
    maxFileBytes: 1000,
    autoFinalizeMinutes: 30,
    files: [],
    createdAt: '2026-07-06T12:00:00.000Z',
    updatedAt: '2026-07-06T12:00:00.000Z',
    autoFinalizeAt: '2026-07-06T12:30:00.000Z',
    ...patch
  } as GalleryUploadBatch & { actorIdentityId: string };
}

function piwigoCommandRuntimeContext(
  router: CommandRouter,
  patch: Record<string, unknown> = {}
) {
  return {
    router,
    permissions: {} as never,
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'http://piwigo-gallery',
      PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
    } as never,
    flowEngine: { register: vi.fn(), registerPromptHandler: vi.fn() } as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: piwigoTestI18n(),
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    manifest: piwigoGalleryPlugin.manifest,
    dataStore: new MemoryPluginDataStore(),
    databases,
    ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
    configFor: async () => ({ enabled: true }),
    enabledFor: async () => true,
    setConfig: vi.fn(async () => undefined),
    enqueuePluginJob: vi.fn(async () => undefined),
    ...patch
  } as never;
}

async function routePiwigoCommand(
  router: CommandRouter,
  body: string,
  messagePatch: Partial<NormalizedMessage>,
  actorAddresses?: string[] | undefined
) {
  const message = {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-07-06T12:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...messagePatch
  } satisfies NormalizedMessage;
  const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
  if (!command) {
    throw new Error(`Not a command: ${body}`);
  }
  return router.route({
    message,
    command,
    transport: new MockTransportAdapter(),
    actor: {
      wid: message.senderWid,
      identityAddress: piwigoTestIdentityAddress(
        message.senderWid,
        actorAddresses ?? [message.senderWid],
        message.senderWid
      ),
      fromMe: false
    }
  });
}

function piwigoDocumentEvent(messageId: string): PluginMessageEvent {
  return {
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    receivedAt: new Date('2026-07-06T12:01:00.000Z'),
    actorIdentityId: TEST_ACTOR_IDENTITY_ID,
    actorWid: '351928338869@c.us',
    actor: {
      wid: '351928338869@c.us',
      identityAddress: piwigoTestIdentityAddress(
        '118000720031768@lid',
        ['118000720031768@lid', '351928338869@c.us']
      ),
      fromMe: false
    },
    isCommandLike: false,
    mentionsBot: false,
    message: {
      id: messageId,
      chatId: 'group@g.us',
      authorWid: '118000720031768@lid',
      senderWid: '118000720031768@lid',
      senderDisplayName: 'Diogo Batista',
      fromMe: false,
      timestamp: new Date('2026-07-06T12:01:00.000Z'),
      type: 'document',
      body: '',
      hasMedia: true,
      mediaMimeType: 'image/jpeg',
      links: [],
      mentions: [],
      context: 'group'
    }
  };
}

function piwigoMediaEvent(
  messageId: string,
  type: string,
  messagePatch: Partial<PluginMessageEvent['message']> = {}
): PluginMessageEvent {
  const mediaMimeType = type === 'video'
    ? 'video/mp4'
    : type === 'image'
      ? 'image/jpeg'
      : undefined;
  return {
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    receivedAt: new Date('2026-07-06T12:01:00.000Z'),
    actorIdentityId: TEST_ACTOR_IDENTITY_ID,
    actorWid: '351928338869@c.us',
    actor: {
      wid: '351928338869@c.us',
      identityAddress: piwigoTestIdentityAddress(
        '118000720031768@lid',
        ['118000720031768@lid', '351928338869@c.us']
      ),
      fromMe: false
    },
    isCommandLike: false,
    mentionsBot: false,
    message: {
      id: messageId,
      chatId: 'group@g.us',
      authorWid: '118000720031768@lid',
      senderWid: '118000720031768@lid',
      senderDisplayName: 'Diogo Batista',
      fromMe: false,
      timestamp: new Date('2026-07-06T12:01:00.000Z'),
      type,
      body: '',
      hasMedia: true,
      ...(mediaMimeType ? { mediaMimeType } : {}),
      links: [],
      mentions: [],
      context: 'group',
      ...messagePatch
    }
  };
}

function piwigoMediaDumpHintJob(messageId: string, payloadPatch: Record<string, unknown> = {}): PluginJobEvent {
  return {
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    receivedAt: new Date('2026-07-06T12:01:05.000Z'),
    jobName: PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB,
    payload: {
      chatId: 'group@g.us',
      messageId,
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      ...payloadPatch
    },
    runAt: new Date('2026-07-06T12:01:05.000Z')
  };
}

function createPiwigoMessageHooks(input: {
  config?: Record<string, unknown> | undefined;
  dataStore?: MemoryPluginDataStore | undefined;
  ephemeralStore?: MemoryPluginEphemeralStore | undefined;
  i18n?: unknown;
  mediaStore?: unknown;
} = {}) {
  return createPiwigoGalleryHooks({
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    manifest: piwigoGalleryPlugin.manifest,
    config: {} as never,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    audit: { record: vi.fn(async () => undefined) },
    dataStore: input.dataStore ?? new MemoryPluginDataStore(),
    databases,
    ephemeralStore: input.ephemeralStore ?? new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: (input.i18n ?? piwigoTestI18n()) as never,
    configFor: vi.fn(async () => input.config ?? { enabled: true }),
    enabledFor: vi.fn(async () => true),
    ...piwigoIdentityRuntime()
  } as never);
}

function piwigoIdentityRuntime() {
  const identity = piwigoTestIdentityAddress(
    '118000720031768@lid',
    ['118000720031768@lid', '351928338869@c.us'],
    '118000720031768@lid'
  );
  return {
    resolveStableIdentityById: vi.fn(async (identityId: string) => {
      if (identityId !== TEST_ACTOR_IDENTITY_ID) {
        throw new Error(`Unknown test identity ${identityId}.`);
      }
      return identity;
    }),
    resolveIdentityAddress: vi.fn(async (wid: string) => {
      if (!identity.aliases.includes(wid)) {
        throw new Error(`Unknown test address ${wid}.`);
      }
      return identity;
    })
  };
}

function piwigoTestIdentityAddress(
  wid: string,
  aliases: string[] = [wid],
  deliveryChatId = aliases[0] ?? wid
) {
  return {
    ...identityAddressResolution(wid, aliases, deliveryChatId),
    identityId: TEST_ACTOR_IDENTITY_ID
  };
}

function piwigoOk(result: unknown): Response {
  return new Response(JSON.stringify({ stat: 'ok', result }));
}

function piwigoFail(message: string, err = 403): Response {
  return new Response(JSON.stringify({ stat: 'fail', err, message }));
}

function piwigoTestI18n(
  translate: (key: string, params?: Record<string, unknown>) => string = translatePiwigoMessage
) {
  const translator = () => (
    key: string,
    params: Record<string, unknown> = {}
  ) => translate(key, params);
  return {
    getDefaultLocale: () => 'en',
    translator,
    translatorForIdentity: vi.fn(async () => translator()),
    translatorForScope: vi.fn(async () => translator())
  } as never;
}

function translatePiwigoMessage(key: string, params: Record<string, unknown> = {}): string {
  return (piwigoGalleryMessages[key] ?? key)
    .replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
}

function requestBodyParam(init: RequestInit | undefined, name: string): string | null {
  const body = init?.body;
  if (body instanceof URLSearchParams) {
    return body.get(name);
  }
  if (body instanceof FormData) {
    const value = body.get(name);
    return typeof value === 'string' ? value : null;
  }
  return null;
}

function sha256Text(value: string): string {
  return createHash('sha256').update(value).digest('hex');
}
