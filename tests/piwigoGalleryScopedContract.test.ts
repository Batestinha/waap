import { bindHostPluginJobs } from './platform/plugins/official/testUtils';
import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { CommandRouter } from '../src/adminBot/router/commandRouter';
import { parseCommand } from '../src/adminBot/router/commandParser';
import { I18nService } from '../src/platform/i18n';
import { OidcClientCredentialsTokenProvider } from '../src/platform/identity/clientCredentialsTokenProvider';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { PluginAction } from '../src/platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabase,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginJobEvent, PluginMessageEvent } from '../src/platform/pluginRuntime/types';
import { MockTransportAdapter, type NormalizedMessage } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';
import {
  parsePiwigoGalleryConfig,
  PIWIGO_GALLERY_UNLIMITED_FILE_BYTES,
  renderPiwigoAlbumAnnouncementTemplate,
  renderPiwigoMediaDumpDocumentsHint,
  resolvePiwigoUploadMaxBytes
} from '../.cache/official-plugin-tests/piwigo-gallery/src/config';
import { selectAuthorizedPrivateGalleryScope } from '../.cache/official-plugin-tests/piwigo-gallery/src/commands';
import { type ConfiguredPiwigoGalleryScope } from '../.cache/official-plugin-tests/piwigo-gallery/src/eligibility';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import { createPiwigoGalleryHooks } from '../.cache/official-plugin-tests/piwigo-gallery/src/hooks';
import {
  PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_FINALIZE_JOB,
  PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import { piwigoGalleryMessages } from '../.cache/official-plugin-tests/piwigo-gallery/src/messages';
import { PiwigoGalleryClient } from '../.cache/official-plugin-tests/piwigo-gallery/src/piwigoClient';
import { FederatedTopomareGalleryPrincipalResolver } from '../.cache/official-plugin-tests/piwigo-gallery/src/topomarePrincipal';
import {
  claimBatchFinalization,
  clearActiveBatch,
  createBatch,
  galleryDatabase,
  getActiveBatch,
  getAlbumAnnouncement,
  getBatch,
  getDraft,
  resolveGalleryConnection,
  saveAlbumAnnouncement,
  type NewGalleryUploadBatch
} from '../.cache/official-plugin-tests/piwigo-gallery/src/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';

let databaseRoot: string;
let databases: PluginDatabaseRegistry;
let galleryDb: PluginDatabase;
const TEST_ACTOR_IDENTITY_ID = 'identity-diogo';
const TEST_TOPOMARE_USER_ID = '0198b63a-c716-7ced-a969-7e11f03a9085';
const TEST_PIWIGO_USER_ID = 17;

describe('Piwigo gallery scoped contract', () => {
  beforeEach(async () => {
    databaseRoot = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-contract-'));
    const options = {
      rootDir: databaseRoot,
      whatsAppAccountId: 'account-1',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    };
    await migratePluginDatabases(options);
    databases = createPluginDatabaseRegistry(options);
    galleryDb = galleryDatabase(databases);
    vi.spyOn(OidcClientCredentialsTokenProvider.prototype, 'accessToken')
      .mockResolvedValue('service-access-token');
    vi.spyOn(FederatedTopomareGalleryPrincipalResolver.prototype, 'resolveForIdentity')
      .mockImplementation(async (identityId: string) => ({
        topomareUserId: TEST_TOPOMARE_USER_ID,
        wabpProviderNamespace: 'wabp-production',
        wabpIdentityId: identityId
      }));
  });

  afterEach(async () => {
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
    databases.closeAll();
    await rm(databaseRoot, { recursive: true, force: true });
  });

  it('does not fall back to a global gallery connection record', async () => {
    await expect(resolveGalleryConnection(
      parsePiwigoGalleryConfig({ enabled: true }),
      emptyGalleryConnectionDefaults()
    )).resolves.toBeUndefined();
  });

  it('uses deployment defaults and ignores stale scoped connection fields', async () => {
    const config = parsePiwigoGalleryConfig({
      enabled: true,
      piwigoBaseUrl: 'https://stale.example',
      botSecret: 'stale-secret'
    });

    expect(config).not.toHaveProperty('piwigoBaseUrl');
    expect(config).not.toHaveProperty('botSecret');
    await expect(resolveGalleryConnection(config, galleryConnectionDefaults())).resolves.toEqual(
      galleryConnection()
    );
  });

  it('treats zero as no configured upload limit', () => {
    expect(parsePiwigoGalleryConfig({ enabled: true }).maxFileBytes).toBe(0);
    expect(resolvePiwigoUploadMaxBytes(0, 0)).toBe(PIWIGO_GALLERY_UNLIMITED_FILE_BYTES);
    expect(resolvePiwigoUploadMaxBytes(0, 512 * 1024 * 1024)).toBe(512 * 1024 * 1024);
    expect(resolvePiwigoUploadMaxBytes(64 * 1024 * 1024, 0)).toBe(64 * 1024 * 1024);
  });

  it('validates and renders operator-authored album announcement templates', () => {
    const config = parsePiwigoGalleryConfig({
      newAlbumAnnouncementTemplate: 'Novo álbum {album} em {site}, por {user}. Arquivo {2026}.'
    });
    expect(renderPiwigoAlbumAnnouncementTemplate(config.newAlbumAnnouncementTemplate, {
      album: 'Praia',
      site: 'topomare.de',
      user: 'Diogo'
    })).toBe('Novo álbum Praia em topomare.de, por Diogo. Arquivo {2026}.');
    expect(renderPiwigoAlbumAnnouncementTemplate(
      '{{#if user}}Novo álbum {album}, por {user}.{{else}}Novo álbum {album}.{{/if}}',
      { album: 'Praia', site: 'topomare.de', user: '' }
    )).toBe('Novo álbum Praia.');
    expect(() => parsePiwigoGalleryConfig({
      newAlbumAnnouncementTemplate: 'Album {unknown}'
    })).toThrow(/unknown (?:template variable|condition field) \{unknown\}/i);
    expect(() => parsePiwigoGalleryConfig({
      newAlbumAnnouncementTemplate: '{{#if user}}Album {unknown}{{/if}}'
    })).toThrow(/unknown (?:template variable|condition field) \{unknown\}/i);

    const legacyHint = parsePiwigoGalleryConfig({
      mediaDumpDocumentsHint: 'Keep {keepsake} literal.'
    }).mediaDumpDocumentsHint;
    expect(renderPiwigoMediaDumpDocumentsHint(legacyHint, {
      actorDisplayName: undefined,
      isGroup: 'true',
      isPrivate: undefined
    })).toBe('Keep {keepsake} literal.');
    expect(() => parsePiwigoGalleryConfig({
      mediaDumpDocumentsHint: '{{#if isGroup}}Send documents'
    })).toThrow(/unclosed/i);
    expect(() => parsePiwigoGalleryConfig({
      mediaDumpDocumentsHint: '{{#if unknown}}Send documents{{/if}}'
    })).toThrow(/unknown (?:template variable|condition field) \{unknown\}/i);
  });

  it('uses the Topomare subject-bound Piwigo webservice namespace', async () => {
    const fetchMock = vi.fn(async (url: string, _init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      return new Response(JSON.stringify({
        stat: 'ok',
        result: {
          schema_version: 1,
          extensions: ['jpg'],
          media_only: true,
          upload_form_all_types: false,
          max_file_size: 1000
        }
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient(galleryConnection());
    await expect(client.acceptedTypes()).resolves.toEqual({
      extensions: ['jpg'],
      mediaOnly: true,
      maxFileSize: 1000
    });
    expect(fetchMock).toHaveBeenCalledWith(
      'https://gallery.example/ws.php?format=json&method=topomare.gallery.acceptedMediaTypes',
      expect.objectContaining({
        method: 'POST',
        headers: { authorization: 'Bearer service-access-token' },
        redirect: 'error'
      })
    );
  });

  it('rejects upload idempotency keys outside the strict server contract before sending', async () => {
    const client = new PiwigoGalleryClient(galleryConnection());
    const upload = (idempotencyKey: string) => client.uploadForSubject({
      idempotencyKey,
      principal: galleryPrincipal(),
      scopeId: 'scope-1',
      onde: 'Sintra',
      quando: '2026-08-03',
      withUserIds: [4],
      albumSource: { kind: 'manual' },
      piwigoUserId: TEST_PIWIGO_USER_ID,
      filename: 'photo.jpg',
      mimeType: 'image/jpeg',
      buffer: Buffer.from('photo')
    });

    await expect(upload('too-short')).rejects.toBeDefined();
    await expect(upload(`v4:invalid key ${'x'.repeat(16)}`)).rejects.toBeDefined();
    await expect(upload(`v4:${'x'.repeat(125)}`)).rejects.toBeDefined();
  });

  it('sends event album identity and revision only for event-backed uploads', async () => {
    const uploadKey = 'v4:event-upload-key-0000000000000001';
    const fetchMock = vi.fn(async (_url: string, _init?: RequestInit) => piwigoOk(
      subjectUploadResult(uploadKey, {
        category_label: 'Cordas em Portugal dos Pequeninos',
        onde: 'Portugal dos Pequenitos',
        quando: '02-08-2026',
        album_source: {
          kind: 'community-event',
          ref: 'event-1',
          revision: 'a'.repeat(64),
          label: 'Cordas em Portugal dos Pequeninos'
        }
      })
    ));
    vi.stubGlobal('fetch', fetchMock);
    const client = new PiwigoGalleryClient(galleryConnection());

    await client.uploadForSubject({
      idempotencyKey: uploadKey,
      principal: galleryPrincipal(),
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
      piwigoUserId: TEST_PIWIGO_USER_ID,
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

  it('rejects successful-looking Piwigo JSON envelopes on HTTP 401', async () => {
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({
      stat: 'ok',
      result: acceptedTypesResult()
    }), { status: 401 }));
    vi.stubGlobal('fetch', fetchMock);

    const client = new PiwigoGalleryClient(galleryConnection());

    await expect(client.acceptedTypes()).rejects.toMatchObject({
      httpStatus: 401,
      method: 'topomare.gallery.acceptedMediaTypes'
    });
  });

  it('keeps private gallery setup handler-scoped and exposes no legacy link-decision commands', async () => {
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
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
    }, true));

    const commands = router.listCommands();
    const galleryUpload = commands.find((command) => command.namespace === 'gallery' && command.subcommand === 'upload');
    const gallerySignup = commands.find((command) => command.namespace === 'gallery' && command.subcommand === 'signup');
    const registerGallery = commands.find((command) => command.namespace === 'register' && command.subcommand === 'gallery');
    const sendGallery = commands.find((command) => command.namespace === 'send' && command.subcommand === 'gallery');
    const standaloneUpload = commands.find((command) => command.namespace === 'upload' && command.subcommand === '*');
    const loginGallery = commands.find((command) => command.namespace === 'login' && command.subcommand === 'gallery');
    const galleryDownload = commands.find((command) => command.namespace === 'gallery' && command.subcommand === 'download');
    const acceptLink = commands.find((command) => command.namespace === 'accept');
    const refuseLink = commands.find((command) => command.namespace === 'refuse');

    expect(galleryUpload?.metadata).toMatchObject({
      invocation: 'either',
      conversation: 'same_chat',
      privateScopeAuthorization: 'handler',
      targets: [{ kind: 'scope' }]
    });
    expect(galleryUpload?.metadata.privateManagedTarget).toBeUndefined();
    expect(gallerySignup).toBeUndefined();
    expect(registerGallery).toBeUndefined();
    expect(sendGallery).toBeUndefined();
    expect(standaloneUpload).toBeUndefined();
    expect(loginGallery).toBeUndefined();
    expect(galleryDownload).toBeUndefined();
    expect(acceptLink).toBeUndefined();
    expect(refuseLink).toBeUndefined();
    expect(piwigoGalleryPlugin.manifest.commands).not.toContain('/accept');
    expect(piwigoGalleryPlugin.manifest.commands).not.toContain('/refuse');
    expect(piwigoGalleryPlugin.manifest.commands).not.toContain('/gallery signup');
    expect(piwigoGalleryPlugin.manifest.commands).not.toContain('/gallery download image 123');
    for (const body of ['/accept', '/refuse']) {
      await expect(routePiwigoCommand(router, body, {
        chatId: '351910000000@c.us',
        senderWid: '351910000000@c.us',
        authorWid: '351910000000@c.us',
        context: 'private'
      })).resolves.toMatchObject({ handled: false });
    }
  });

  it('starts uploads with the centrally authorized Topomare subject when the sender is a LID', async () => {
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
    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: galleryAppConfig() as never,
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
    }, true));
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.integrationStatus') {
        return piwigoOk(integrationStatusResult());
      }
      if (method === 'topomare.gallery.peopleForSubject') {
        expect(requestBodyParam(init, 'topomare_user_id')).toBe(TEST_TOPOMARE_USER_ID);
        expect(requestBodyParam(init, 'wabp_identity_id')).toBe(TEST_ACTOR_IDENTITY_ID);
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk(subjectPeopleResult());
      }
      if (method === 'topomare.gallery.acceptedMediaTypes') {
        return piwigoOk(acceptedTypesResult());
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
    }, ['118000720031768@lid', '351900000001@c.us']);

    expect(result.response).toEqual({ kind: 'none' });
    expect(getDraft(galleryDb, 'scope-1', 'flow-1')).toMatchObject({
      chatId: 'group@g.us',
      collectionChatId: '118000720031768@lid',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: '351900000001@c.us',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID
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
    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: galleryAppConfig() as never,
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
    }, true));
    const fetchMock = vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.peopleForSubject') {
        expect(requestBodyParam(init, 'topomare_user_id')).toBe(TEST_TOPOMARE_USER_ID);
        expect(requestBodyParam(init, 'wabp_identity_id')).toBe(TEST_ACTOR_IDENTITY_ID);
        expect(requestBodyParam(init, 'scope_id')).toBe('scope-1');
        return piwigoOk(subjectPeopleResult());
      }
      if (method === 'topomare.gallery.acceptedMediaTypes') {
        return piwigoOk(acceptedTypesResult());
      }
      if (method === 'topomare.gallery.integrationStatus') {
        return piwigoOk(integrationStatusResult());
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
    }, ['118000720031768@lid', '351900000001@c.us']);

    expect(result.response).toEqual({ kind: 'none' });
    expect(getDraft(galleryDb, 'scope-1', 'flow-1')).toMatchObject({
      chatId: 'group@g.us',
      collectionChatId: '118000720031768@lid',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      actorWid: '351900000001@c.us',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID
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
      originMessage: expect.objectContaining({
        chatId: 'group@g.us',
        senderWid: '118000720031768@lid',
        authorWid: '118000720031768@lid'
      })
    }));
    expect(startFlow).toHaveBeenCalledOnce();
    expect(startFlow.mock.calls[0]?.[0]).not.toHaveProperty('privateDeliveryFallback');
    expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: 'official.community-events.album-source.v1',
      method: 'listCandidates',
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    }));
    expect(registerPromptHandler).toHaveBeenCalledOnce();
  });

  it('directs subject-unavailable upload users to account setup instead of starting an upload', async () => {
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
    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
      router,
      permissions: {} as never,
      config: galleryAppConfig() as never,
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
    }, true));
    const fetchMock = vi.fn(async (url: string) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.integrationStatus') {
        return piwigoOk(integrationStatusResult());
      }
      if (method === 'topomare.gallery.peopleForSubject') {
        return piwigoFail('Topomare subject is not authorized for this Piwigo scope', 404);
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    });
    vi.stubGlobal('fetch', fetchMock);

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: '351900000001@c.us',
      senderWid: '351900000001@c.us',
      authorWid: '351900000001@c.us',
      senderDisplayName: 'Diogo Batista',
      context: 'private'
    });

    expect(result.response).toMatchObject({
      kind: 'text',
      text: translatePiwigoMessage('official.piwigo-gallery.accountRequired')
    });
    expect(startFlow).not.toHaveBeenCalled();
    expect(registerPromptHandler).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledTimes(2);
  });

  it('indexes active upload batches under the authoritative actor identity', async () => {
    const batch: NewGalleryUploadBatch = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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
    expect(getActiveBatch(galleryDb, 'scope-1', 'group@g.us', '351900000001@c.us'))
      .toBeUndefined();
    clearActiveBatch(galleryDb, batch);
    expect(getActiveBatch(galleryDb, 'scope-1', 'group@g.us', TEST_ACTOR_IDENTITY_ID))
      .toBeUndefined();
  });

  it('routes and accepts the first private document in the active private collection inbox', async () => {
    const privateChatId = '351900000001@c.us';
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
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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

  it('does not stage or append a document when release preflight fails', async () => {
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-preflight-blocked',
      collectionChatId: 'group@g.us'
    }));
    const stageMessage = vi.fn();
    const hooks = createPiwigoMessageHooks({
      mediaStore: {
        stageMessage,
        read: vi.fn(),
        delete: vi.fn()
      }
    });
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight')
      .mockRejectedValue(new Error('release is not ready'));

    const actions = await hooks.onMessage?.(piwigoDocumentEvent('document-preflight-blocked'));

    expect(stageMessage).not.toHaveBeenCalled();
    expect(getBatch(galleryDb, 'scope-1', 'batch-preflight-blocked')).toMatchObject({
      status: 'collecting',
      deadlineGeneration: 1,
      version: 1,
      files: []
    });
    expect(actions).toEqual([expect.objectContaining({
      type: 'message.sendText',
      quotedMessageId: 'document-preflight-blocked',
      text: expect.stringContaining('Gallery upload failed')
    })]);
  });

  it.each(['private', 'group'] as const)('finalizes a private collection from a %s command and keeps the receipt private', async (invocationContext) => {
    const privateChatId = '351900000001@c.us';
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
    const explainPermission = vi.fn(async () => ({ allowed: true, reasons: [] }));
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true, ...(invocationContext === 'group'
        ? { scopeId: 'scope-1', groupId: 'group-1', groupWid: 'group@g.us', managementMode: 'MANAGE' } : {}) })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      enqueuePluginJob,
      explainPermission
    }));

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: invocationContext === 'group' ? 'group@g.us' : privateChatId,
      senderWid: privateChatId,
      authorWid: privateChatId,
      context: invocationContext
    }, ['118000720031768@lid', privateChatId]);

    expect(result.response).toBeUndefined();
    expect(getBatch(galleryDb, 'scope-1', 'batch-private-upload')).toMatchObject({
      status: 'collecting',
      collectionChatId: privateChatId,
      groupWid: 'group@g.us',
      deadlineGeneration: 2
    });
    if (invocationContext === 'private') expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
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
    if (invocationContext === 'group') {
      expect(result.pluginActions?.[0]).not.toHaveProperty('quotedMessageId');
      expect(result.commandConversation).toMatchObject({ originChatId: 'group@g.us', requesterChatId: privateChatId });
    }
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

  it('does not mutate an active batch when manual-finalization preflight fails', async () => {
    const privateChatId = '351900000001@c.us';
    createBatch(galleryDb, privateUploadBatch({
      id: 'batch-manual-preflight-blocked',
      collectionChatId: privateChatId,
      files: [{
        mediaId: 'media-manual-preflight-blocked',
        messageId: 'document-manual-preflight-blocked',
        filename: 'photo.jpg',
        mimeType: 'image/jpeg',
        sizeBytes: 10,
        status: 'staged'
      }]
    }));
    const router = new CommandRouter(
      { authorize: vi.fn(async () => ({ allowed: true })) } as never,
      undefined,
      false,
      new I18nService()
    );
    piwigoGalleryPlugin.registerCommands?.(piwigoCommandRuntimeContext(router, {
      explainPermission: vi.fn(async () => ({ allowed: true }))
    }));
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight')
      .mockRejectedValue(new Error('release is not ready'));
    const before = getBatch(galleryDb, 'scope-1', 'batch-manual-preflight-blocked');

    const result = await routePiwigoCommand(router, '/gallery upload', {
      chatId: privateChatId,
      senderWid: privateChatId,
      authorWid: privateChatId,
      context: 'private'
    }, ['118000720031768@lid', privateChatId]);

    expect(result.response).toEqual({
      kind: 'text',
      text: piwigoGalleryMessages['official.piwigo-gallery.uploadStateUnavailable']
    });
    expect(result.pluginActions).toContainEqual(expect.objectContaining({
      type: 'audit.record',
      action: 'piwigo-gallery.upload.state-lookup-failed',
      metadataJson: expect.objectContaining({ stage: 'finalization-subject-preflight' })
    }));
    expect(getBatch(galleryDb, 'scope-1', 'batch-manual-preflight-blocked')).toEqual(before);
  });

  it('reports a finalizing gallery upload without enqueueing another job', async () => {
    const privateChatId = '351900000001@c.us';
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
      senderWid: '351900000001@c.us',
      authorWid: '351900000001@c.us',
      context: 'group'
    }, ['118000720031768@lid', '351900000001@c.us']);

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
      senderWid: '351900000001@c.us',
      authorWid: '351900000001@c.us',
      context: 'group'
    }, ['118000720031768@lid', '351900000001@c.us']);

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

  it('does not register removed gallery command paths', async () => {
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
    const legacyRegister = await routePiwigoCommand(router, '/register gallery Diogo', {
      context: 'private'
    });

    expect(legacySend.handled).toBe(false);
    expect(legacyUpload.handled).toBe(false);
    expect(legacyRegister.handled).toBe(false);
  });

  it('cancels an active private collection even when the generic cancel route has no scope', async () => {
    const privateChatId = '351900000001@c.us';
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
    const privateChatId = '351900000001@c.us';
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
        actorIdentityId: TEST_ACTOR_IDENTITY_ID,
        actorDisplayName: 'Diogo Batista',
        chatSurface: 'group'
      },
      dedupeKey: `${PIWIGO_GALLERY_MEDIA_DUMP_HINT_JOB}:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}:album-message-1`
    }]);
  });

  it('snapshots the authoritative actor display name when message metadata omits it', async () => {
    const hooks = createPiwigoMessageHooks();
    const event = piwigoMediaEvent('album-message-resolved-name', 'album', {
      senderDisplayName: undefined
    });
    event.actor = {
      ...event.actor,
      identityAddress: {
        ...event.actor.identityAddress,
        displayName: 'Resolved Diogo'
      }
    };

    const actions = await hooks.onMessage?.(event);

    expect(actions).toEqual([
      expect.objectContaining({
        type: 'plugin.enqueueJob',
        payload: expect.objectContaining({ actorDisplayName: 'Resolved Diogo' })
      })
    ]);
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

  it('audits a malformed localized document hint and keeps its cooldown', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId);
    const hooks = createPiwigoMessageHooks({
      ephemeralStore,
      i18n: piwigoTestI18n((key, params) => {
        if (key === 'official.piwigo-gallery.mediaDumpDocumentsHint') {
          return '{{#if isGroup}}Broken';
        }
        return translatePiwigoMessage(key, params);
      })
    });

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('bad-localized-hint'));

    expect(actions).toEqual([{
      type: 'audit.record',
      action: 'piwigo-gallery.media-dump-hint.skipped',
      metadataJson: { reason: 'template-invalid' }
    }]);
    await expect(ephemeralStore.get(
      `media-dump-reminder:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}`
    )).resolves.toMatchObject({ messageId: 'bad-localized-hint' });
    await expect(hooks.onPluginJob?.(piwigoMediaDumpHintJob('bad-localized-hint-2'))).resolves.toBeUndefined();
  });

  it('rejects legacy alias-only media dump hint jobs', async () => {
    const hooks = createPiwigoMessageHooks();

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('legacy-album-message', {
      actorIdentityId: undefined,
      actorWid: '118000720031768@lid',
      actorAliases: ['118000720031768@lid', '351900000001@c.us']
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
        actorIdentityId: TEST_ACTOR_IDENTITY_ID,
        actorDisplayName: 'Diogo Batista',
        chatSurface: 'group'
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

  it('renders private-safe media dump hint conditions and quietly dedupes empty output', async () => {
    const ephemeralStore = new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId);
    const hooks = createPiwigoMessageHooks({
      ephemeralStore,
      config: {
        enabled: true,
        mediaDumpDocumentsHint: '{{#if actorDisplayName}}Hi {actorDisplayName}. {{#if isGroup}}Group upload.{{else}}Private upload.{{/if}}{{/if}}'
      }
    });

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-conditional', {
      actorDisplayName: 'Diogo {{#if isPrivate}}unchanged{{/if}}',
      chatSurface: 'private',
      chatId: '351900000001@c.us'
    }));
    expect(actions).toEqual([{
      type: 'message.sendText',
      chatId: '351900000001@c.us',
      quotedMessageId: 'album-message-conditional',
      text: 'Hi Diogo {{#if isPrivate}}unchanged{{/if}}. Private upload.'
    }]);

    const suppressingStore = new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId);
    const suppressingHooks = createPiwigoMessageHooks({
      ephemeralStore: suppressingStore,
      config: {
        enabled: true,
        mediaDumpDocumentsHint: '{{#if actorDisplayName}}Send documents.{{/if}}'
      }
    });
    const emptyJob = piwigoMediaDumpHintJob('album-message-empty', { actorDisplayName: undefined });
    expect(await suppressingHooks.onPluginJob?.(emptyJob)).toBeUndefined();
    expect(await suppressingHooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-empty-2'))).toBeUndefined();
    await expect(suppressingStore.get(
      `media-dump-reminder:scope-1:group@g.us:${TEST_ACTOR_IDENTITY_ID}`
    )).resolves.toMatchObject({ messageId: 'album-message-empty' });
  });

  it('authorizes private hint delivery against the managed target group', async () => {
    const explainPermission = vi.fn(async () => ({ allowed: true, reasons: [] }));
    const hooks = createPiwigoMessageHooks({ explainPermission });

    const actions = await hooks.onPluginJob?.(piwigoMediaDumpHintJob('album-message-private', {
      chatId: '351900000001@c.us',
      chatSurface: 'private'
    }));

    expect(actions).toEqual([
      expect.objectContaining({
        type: 'message.sendText',
        chatId: '351900000001@c.us'
      })
    ]);
    expect(explainPermission).toHaveBeenCalledWith(expect.objectContaining({
      scopeId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us'
    }));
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
    const batch: NewGalleryUploadBatch = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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

  it('uploads staged files with the immutable Topomare subject binding', async () => {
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
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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
    const uploadSubjects: string[] = [];
    const uploadKeys: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.integrationStatus') {
        return piwigoOk(integrationStatusResult());
      }
      if (method === 'topomare.gallery.peopleForSubject') {
        return piwigoOk(subjectPeopleResult());
      }
      if (method === 'topomare.gallery.uploadForSubject') {
        uploadSubjects.push(requestBodyParam(init, 'topomare_user_id') ?? '');
        const key = requestBodyParam(init, 'idempotency_key') ?? '';
        uploadKeys.push(key);
        return piwigoOk(subjectUploadResult(key));
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));

    const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: galleryAppConfig() as never,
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
    }) as never);

    const actions = await hooks.onPluginJob?.({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      scopeId: 'scope-1',
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      payload: { batchId: 'batch-1', deadlineGeneration: 1, forced: true },
      runAt: new Date('2026-07-06T12:01:00.000Z'),
      receivedAt: new Date('2026-07-06T12:01:00.000Z')
    });

    expect(uploadSubjects).toEqual([TEST_TOPOMARE_USER_ID]);
    expect(uploadKeys).toEqual([expect.stringMatching(/^v4:[A-Za-z0-9][A-Za-z0-9._:-]{12,123}$/)]);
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
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method === 'topomare.gallery.integrationStatus') {
        return piwigoOk(integrationStatusResult());
      }
      if (method === 'topomare.gallery.peopleForSubject') {
        return piwigoOk(subjectPeopleResult());
      }
      if (method === 'topomare.gallery.uploadForSubject') {
        uploads += 1;
        if (uploads === 1) {
          return new Response('<html>Request Entity Too Large</html>', { status: 413 });
        }
        return piwigoOk(subjectUploadResult(requestBodyParam(init, 'idempotency_key') ?? ''));
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: galleryAppConfig() as never,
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
    }) as never);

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
      if (method === 'topomare.gallery.downloadAnnouncementMedia') {
        const imageId = requestBodyParam(init, 'image_id') ?? '';
        downloadedImageIds.push(imageId);
        const ext = imageId === '2' || imageId === '4' ? 'mp4' : 'jpg';
        const content = `media-${imageId}`;
        expect(requestBodyParam(init, 'expected_sha256')).toBe(sha256Text(content));
        return piwigoOk({
          schema_version: 1,
          image_id: Number(imageId),
          filename: `media-${imageId}.${ext}`,
          mime_type: ext === 'mp4' ? 'video/mp4' : 'image/jpeg',
          size_bytes: Buffer.byteLength(content),
          content_base64: Buffer.from(content).toString('base64'),
          sha256: sha256Text(content)
        });
      }
      throw new Error(`Unexpected Piwigo method: ${method}`);
    }));
    const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: galleryAppConfig() as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: store,
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n((key, params = {}) => key === 'official.piwigo-gallery.albumAnnouncementCaption'
        ? 'Novo álbum {album} adicionado a {site} por {user}.'
        : translatePiwigoMessage(key, params)),
      configFor: vi.fn(async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      })),
      enabledFor: vi.fn(async () => true)
    }) as never);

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

  it('suppresses an empty conditional album caption without suppressing media delivery', async () => {
    saveAlbumAnnouncement(galleryDb, {
      id: 'announcement-empty-caption',
      dedupeKey: 'upload-empty-caption:7',
      scopeId: 'scope-1',
      albumId: '7',
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo Batista',
      observedAt: '2026-07-06T12:00:00.000Z',
      announceAt: '2026-07-06T14:00:00.000Z',
      status: 'pending',
      files: [
        { imageId: 1, sha256: sha256Text('media-1'), filename: 'first.jpg', mimeType: 'image/jpeg' }
      ]
    });
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      const method = new URL(url).searchParams.get('method');
      if (method !== 'topomare.gallery.downloadAnnouncementMedia') {
        throw new Error(`Unexpected Piwigo method: ${method}`);
      }
      expect(requestBodyParam(init, 'image_id')).toBe('1');
      return piwigoOk({
        schema_version: 1,
        image_id: 1,
        filename: 'media-1.jpg',
        mime_type: 'image/jpeg',
        size_bytes: Buffer.byteLength('media-1'),
        content_base64: Buffer.from('media-1').toString('base64'),
        sha256: sha256Text('media-1')
      });
    }));
    const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: galleryAppConfig() as never,
      logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
      audit: { record: vi.fn(async () => undefined) },
      dataStore: new MemoryPluginDataStore(),
      databases,
      ephemeralStore: new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: piwigoTestI18n(),
      configFor: vi.fn(async () => ({
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementTemplate: '{{#if user}}{{/if}}'
      })),
      enabledFor: vi.fn(async () => true)
    }) as never);

    const actions = await hooks.onPluginJob?.({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      scopeId: 'scope-1',
      groupWid: 'announcements@g.us',
      jobName: PIWIGO_GALLERY_ANNOUNCE_NEW_ALBUM_JOB,
      payload: { announcementId: 'announcement-empty-caption' },
      runAt: new Date('2026-07-06T14:00:00.000Z'),
      receivedAt: new Date('2026-07-06T14:00:00.000Z')
    });

    const media = actions?.find((action) => action.type === 'message.sendMedia');
    expect(media).toEqual(expect.objectContaining({
      type: 'message.sendMedia',
      chatId: 'announcements@g.us'
    }));
    expect(media).not.toHaveProperty('caption');
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'plugin.enqueueJob',
      abortBatchOnFailure: true,
      payload: expect.objectContaining({ announcementId: 'announcement-empty-caption', recoveryClaimId: expect.any(String) })
    }));
    expect(actions).toContainEqual(expect.objectContaining({
      type: 'plugin.enqueueJob',
      abortBatchOnFailure: true,
      payload: expect.objectContaining({
        announcementId: 'announcement-empty-caption',
        position: 0,
        phase: 'file-delivered'
      })
    }));
  });

  it('preserves concurrent document appends for the same active batch', async () => {
    const store = new MemoryPluginDataStore();
    const batch: NewGalleryUploadBatch = {
      id: 'batch-1',
      status: 'collecting',
      scopeId: 'scope-1',
      groupWid: 'group@g.us',
      chatId: 'group@g.us',
      collectionChatId: 'group@g.us',
      actorWid: '118000720031768@lid',
      actorIdentityId: TEST_ACTOR_IDENTITY_ID,
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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
    stubGallerySubjectContract();
    const hooks = createPiwigoGalleryHooks(bindHostPluginJobs({
      pluginId: piwigoGalleryPlugin.manifest.pluginId,
      manifest: piwigoGalleryPlugin.manifest,
      config: galleryAppConfig() as never,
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
    }) as never);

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
      topomareUserId: TEST_TOPOMARE_USER_ID,
      piwigoUserId: TEST_PIWIGO_USER_ID,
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

  it('collapses physical groups by scope and auto-selects the sole subject-authorized gallery', async () => {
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
      scopeLabel: scopeId === 'scope-topo' ? 'Topo & Maré' : 'Testing',
      label,
      config: parsePiwigoGalleryConfig({ enabled: true }),
      connection: galleryConnection()
    });
    const people = vi.fn(async (scope: ConfiguredPiwigoGalleryScope) =>
      scope.scopeId === 'scope-topo'
        ? {
            principal: galleryPrincipal(),
            piwigoUserId: TEST_PIWIGO_USER_ID,
            peopleResult: {
              people: [{ id: 4, label: 'Diogo Batista' }],
              piwigoUserId: TEST_PIWIGO_USER_ID
            }
          }
        : undefined
    );

    const selection = await selectAuthorizedPrivateGalleryScope([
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
      actor: {
        principal: { topomareUserId: TEST_TOPOMARE_USER_ID },
        piwigoUserId: TEST_PIWIGO_USER_ID
      }
    });
    expect(people.mock.calls.map(([scope]) => scope.scopeId)).toEqual(['scope-topo', 'scope-testing']);
  });

});

function privateUploadBatch(
  patch: Partial<NewGalleryUploadBatch> = {}
): NewGalleryUploadBatch {
  const privateChatId = '351900000001@c.us';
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
    topomareUserId: TEST_TOPOMARE_USER_ID,
    piwigoUserId: TEST_PIWIGO_USER_ID,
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
  };
}

function piwigoCommandRuntimeContext(
  router: CommandRouter,
  patch: Record<string, unknown> = {}
) {
  stubGallerySubjectContract();
  return bindHostPluginJobs({
    router,
    permissions: {} as never,
    config: galleryAppConfig() as never,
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
  }, true) as never;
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
    actorWid: '351900000001@c.us',
    actor: {
      wid: '351900000001@c.us',
      identityAddress: piwigoTestIdentityAddress(
        '118000720031768@lid',
        ['118000720031768@lid', '351900000001@c.us']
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
    actorWid: '351900000001@c.us',
    actor: {
      wid: '351900000001@c.us',
      identityAddress: piwigoTestIdentityAddress(
        '118000720031768@lid',
        ['118000720031768@lid', '351900000001@c.us']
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
  explainPermission?: PluginRuntimeContext['explainPermission'] | undefined;
} = {}) {
  stubGallerySubjectContract();
  return createPiwigoGalleryHooks(bindHostPluginJobs({
    pluginId: piwigoGalleryPlugin.manifest.pluginId,
    manifest: piwigoGalleryPlugin.manifest,
    config: galleryAppConfig() as never,
    logger: { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() } as never,
    audit: { record: vi.fn(async () => undefined) },
    dataStore: input.dataStore ?? new MemoryPluginDataStore(),
    databases,
    ephemeralStore: input.ephemeralStore ?? new MemoryPluginEphemeralStore(piwigoGalleryPlugin.manifest.pluginId),
    ...(input.mediaStore ? { mediaStore: input.mediaStore } : {}),
    ...(input.explainPermission ? { explainPermission: input.explainPermission } : {}),
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: (input.i18n ?? piwigoTestI18n()) as never,
    configFor: vi.fn(async () => input.config ?? { enabled: true }),
    enabledFor: vi.fn(async () => true),
    ...piwigoIdentityRuntime()
  }) as never);
}

function piwigoIdentityRuntime() {
  const identity = piwigoTestIdentityAddress(
    '118000720031768@lid',
    ['118000720031768@lid', '351900000001@c.us'],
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

function galleryAppConfig() {
  return {
    PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example',
    TOPOMARE_OIDC_ISSUER: 'https://id.example/realms/topomare',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: 'topomare-wabp-gallery-service',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: 'wabp-production',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: 'piwigo-production',
    topomareWabpGalleryServiceOidcClientSecret: '0123456789abcdef'
  };
}

function galleryConnectionDefaults() {
  const config = galleryAppConfig();
  return {
    piwigoBaseUrl: config.PIWIGO_GALLERY_DEFAULT_BASE_URL,
    topomareOidcIssuer: config.TOPOMARE_OIDC_ISSUER,
    topomareWabpProviderNamespace: config.TOPOMARE_WABP_PROVIDER_NAMESPACE,
    topomarePiwigoProviderNamespace: config.TOPOMARE_PIWIGO_PROVIDER_NAMESPACE,
    serviceOidcClientId: config.TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID,
    serviceOidcClientSecret: config.topomareWabpGalleryServiceOidcClientSecret
  };
}

function emptyGalleryConnectionDefaults() {
  return {
    piwigoBaseUrl: '',
    topomareOidcIssuer: '',
    topomareWabpProviderNamespace: '',
    topomarePiwigoProviderNamespace: '',
    serviceOidcClientId: '',
    serviceOidcClientSecret: ''
  };
}

function galleryConnection() {
  return galleryConnectionDefaults();
}

function galleryPrincipal() {
  return {
    topomareUserId: TEST_TOPOMARE_USER_ID,
    wabpProviderNamespace: 'wabp-production',
    wabpIdentityId: TEST_ACTOR_IDENTITY_ID
  };
}

function subjectIdentityEcho() {
  return {
    schema_version: 1,
    topomare_user_id: TEST_TOPOMARE_USER_ID,
    wabp_provider_namespace: 'wabp-production',
    wabp_identity_id: TEST_ACTOR_IDENTITY_ID,
    piwigo_provider_namespace: 'piwigo-production',
    piwigo_user_id: TEST_PIWIGO_USER_ID,
    scope_id: 'scope-1'
  };
}

function subjectPeopleResult() {
  return {
    ...subjectIdentityEcho(),
    people: [{ id: 4, label: 'Diogo Batista' }]
  };
}

function acceptedTypesResult() {
  return {
    schema_version: 1,
    extensions: ['jpg'],
    media_only: true,
    upload_form_all_types: false,
    max_file_size: 1000
  };
}

function subjectUploadResult(
  idempotencyKey: string,
  overrides: Record<string, unknown> = {}
) {
  return {
    ...subjectIdentityEcho(),
    category_id: 7,
    category_label: 'Praia',
    category_url: 'https://gallery.example/index.php?/category/7',
    created_category: false,
    onde: 'Praia',
    quando: '06-07-2026',
    with_user_ids: [4],
    album_source: null,
    image_id: 42,
    url: 'https://gallery.example/picture.php?/42',
    idempotency_key: idempotencyKey,
    ...overrides
  };
}

function integrationStatusResult() {
  return {
    schema_version: 1,
    plugin: 'topomare_wabp_gallery',
    version: '0.4.0',
    release_ready: true,
    blocking_gaps: [],
    capabilities: {
      active_people_contract: { version: 1, subject_bound: true, lifecycle_authority: 'topomare' },
      upload_resolution_contract: {
        version: 1,
        subject_bound: true,
        scope_authority: 'wabp',
        category_url: 'absolute_same_origin_https'
      },
      subject_upload_contract: {
        version: 1,
        subject_authorization_version: 1,
        image_url: 'absolute_same_origin_https',
        category_url: 'absolute_same_origin_https',
        identity_binding: {
          topomare_user_id: true,
          wabp_provider_namespace: true,
          wabp_identity_id: true,
          piwigo_provider_namespace: true,
          piwigo_user_id: true
        },
        idempotency: {
          version: 4,
          required: true,
          key_pattern: '^v4:[A-Za-z0-9][A-Za-z0-9._:-]{12,123}$',
          stable_image_id: true,
          stable_wabp_identity_binding: true,
          album_source_binding: true
        }
      },
      event_community_album_source: {
        version: 1,
        source_kind: 'community-event',
        scope_authority: 'wabp',
        stable_source_mapping: true,
        revision_required: true
      },
      accepted_media_types: { version: 1, media_only: true },
      announcement_media_download: {
        version: 1,
        expected_sha256_required: true,
        encoding: 'base64',
        max_bytes: 32 * 1024 * 1024
      },
      album_upload_observed_callback: {
        version: 3,
        action: 'piwigo.albumUploadObserved',
        stable_event_id: true,
        delivery_mode: 'durable_per_file_outbox',
        file_sha256_required: true,
        payload_fields: [
          'eventId', 'scopeId', 'albumId', 'albumName', 'siteLabel',
          'userDisplayName', 'observedAt', 'files'
        ]
      },
      consumer_preflight: {
        version: 1,
        release_ready_required: true,
        required_capability_versions: {
          active_people_contract: 1,
          upload_resolution_contract: 1,
          subject_upload_contract: 1,
          subject_upload_idempotency: 4,
          event_community_album_source: 1,
          accepted_media_types: 1,
          announcement_media_download: 1,
          album_upload_observed_callback: 3
        }
      }
    }
  };
}

function stubGallerySubjectContract(): void {
  vi.spyOn(PiwigoGalleryClient.prototype, 'preflight').mockResolvedValue({
    plugin: 'topomare_wabp_gallery',
    version: '0.4.0',
    releaseReady: true,
    blockingGaps: [],
    announcementDownloadMaxBytes: 32 * 1024 * 1024,
    capabilities: {
      activePeopleContractVersion: 1,
      uploadResolutionContractVersion: 1,
      subjectUploadContractVersion: 1,
      subjectUploadIdempotencyVersion: 4,
      eventCommunityAlbumSourceVersion: 1,
      acceptedMediaTypesVersion: 1,
      announcementMediaDownloadVersion: 1,
      albumUploadObservedCallbackVersion: 3
    }
  });
  vi.spyOn(PiwigoGalleryClient.prototype, 'people').mockResolvedValue({
    people: [{ id: 4, label: 'Diogo Batista' }],
    piwigoUserId: TEST_PIWIGO_USER_ID
  });
}
