import { bindHostPluginJobs } from './platform/plugins/official/testUtils';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { FlowPromptLockHandler } from '../src/adminBot/flows/flowEngine';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { piwigoGalleryPlugin } from '../.cache/official-plugin-tests/piwigo-gallery/src';
import {
  galleryConfirmPurpose,
  PIWIGO_GALLERY_UPLOAD_FLOW_TYPE
} from '../.cache/official-plugin-tests/piwigo-gallery/src/flow';
import {
  PIWIGO_GALLERY_FINALIZE_JOB,
  PIWIGO_GALLERY_PLUGIN_ID,
  PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL,
  piwigoGalleryDatabases
} from '../.cache/official-plugin-tests/piwigo-gallery/src/manifest';
import { piwigoGalleryMessages } from '../.cache/official-plugin-tests/piwigo-gallery/src/messages';
import { PiwigoGalleryClient } from '../.cache/official-plugin-tests/piwigo-gallery/src/piwigoClient';
import { FederatedTopomareGalleryPrincipalResolver } from '../.cache/official-plugin-tests/piwigo-gallery/src/topomarePrincipal';
import {
  galleryDatabase,
  getDraft,
  saveDraft
} from '../.cache/official-plugin-tests/piwigo-gallery/src/store';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { MockTransportAdapter } from './support/transportTypes';

describe('Piwigo gallery upload-flow completion handler', () => {
  const roots: string[] = [];
  const registries: PluginDatabaseRegistry[] = [];

  afterEach(async () => {
    vi.useRealTimers();
    vi.restoreAllMocks();
    for (const registry of registries.splice(0)) {
      registry.closeAll();
    }
    await Promise.all(roots.splice(0).map((root) => rm(root, { recursive: true, force: true })));
  });

  it('keeps private collection in the setup chat across queue failure and preserves group provenance', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-03T09:15:00.000Z'));

    const exactGroupWid = '120363000000111@g.us';
    const siblingGroupWid = '120363000000222@g.us';
    const privateChatWid = '351900000001@c.us';
    const flowSessionId = 'flow-diogo-gallery-1';
    const scopeId = 'scope-topo-mar';
    const databaseRegistry = await migratedRegistry();
    const database = galleryDatabase(databaseRegistry);
    const dataStore = new MemoryPluginDataStore();
    const registerPromptHandler = vi.fn();
    const enqueuePluginJob = vi.fn()
      .mockRejectedValueOnce(new Error('queue temporarily unavailable'))
      .mockResolvedValue(undefined);
    const getGroupMetadataSnapshot = vi.fn(async (groupWid: string) => ({
      chatId: groupWid,
      displayName: groupWid === exactGroupWid ? 'Cordas — Topo do Mar' : 'Wrong sibling',
      metadataKeys: ['subject'],
      source: 'whatsmeow.GetGroupInfo' as const
    }));
    const translatorForIdentity = vi.fn(async () => translatePiwigoMessage);
    const eventSource = {
      eventId: 'event-cordas-1',
      revision: 'a'.repeat(64),
      title: 'Cordas em Portugal dos Pequeninos',
      startsAt: '2026-08-02T08:30:00.000Z',
      localDate: '2026-08-02',
      localTime: '09:30',
      timezone: 'Europe/Lisbon',
      place: 'Portugal dos Pequenitos',
      eventStatus: 'completed' as const
    };
    const serviceCall = vi.fn(async () => ({ kind: 'found' as const, event: eventSource }));
    vi.spyOn(FederatedTopomareGalleryPrincipalResolver.prototype, 'resolveForIdentity')
      .mockResolvedValue({
        topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
        wabpProviderNamespace: 'wabp-production',
        wabpIdentityId: 'identity-diogo'
      });
    vi.spyOn(PiwigoGalleryClient.prototype, 'preflight').mockResolvedValue({
      releaseReady: true
    } as never);
    vi.spyOn(PiwigoGalleryClient.prototype, 'people').mockResolvedValue({
      piwigoUserId: 17,
      people: [{ id: 4, label: 'Diogo Batista' }]
    });
    let promptLocked = true;
    const acknowledgePromptLock = vi.fn(async () => {
      if (!promptLocked) {
        return false;
      }
      promptLocked = false;
      return true;
    });
    const flowEngine = {
      register: vi.fn(),
      registerPromptHandler,
      getLockedPromptLock: vi.fn(async () => promptLocked ? {} : undefined),
      acknowledgePromptLock,
      getSessionSnapshot: vi.fn(async () => ({
        id: flowSessionId,
        flowType: PIWIGO_GALLERY_UPLOAD_FLOW_TYPE,
        status: 'COMPLETED',
        chatId: privateChatWid,
        originChatId: exactGroupWid,
        conversationChatId: privateChatWid,
        identityId: 'identity-diogo',
        scopeId,
        state: {
          currentStepId: 'confirmar',
          history: ['source', 'event', 'com', 'confirmar'],
          data: {
            gallery: {
              copy: {
                where: 'Where did you go?',
                when: 'When was it?',
                with: 'Who was there?',
                confirm: 'Start collecting?',
                yes: 'Yes',
                no: 'No'
              },
              people: [{ id: 4, label: 'Diogo Batista' }],
              eventCandidates: [{ ...eventSource, label: 'Cordas — 02-08-2026' }],
              targetLabel: 'Topo & Maré'
            },
            source: ['community-event'],
            event: ['event-cordas-1'],
            com: [4, 8],
            confirmar: ['yes']
          }
        },
        expiresAt: new Date('2026-08-03T09:45:00.000Z')
      }))
    };

    saveDraft(database, {
      flowSessionId,
      flowType: PIWIGO_GALLERY_UPLOAD_FLOW_TYPE,
      scopeId,
      groupId: 'managed-group-cordas',
      groupWid: exactGroupWid,
      chatId: exactGroupWid,
      collectionChatId: privateChatWid,
      actorWid: '118000720031768@lid',
      actorIdentityId: 'identity-diogo',
      topomareUserId: '0198b63a-c716-7ced-a969-7e11f03a9085',
      piwigoUserId: 17,
      actorLabel: 'Diogo Batista',
      acceptedExtensions: ['jpg', 'png'],
      maxFileBytes: 12_000_000,
      autoFinalizeMinutes: 30,
      createdAt: '2026-08-03T09:14:00.000Z'
    });

    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
      router: { register: vi.fn() } as never,
      permissions: {} as never,
      config: galleryAppConfig() as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: {
        getDefaultLocale: () => 'en',
        translator: () => translatePiwigoMessage,
        translatorForIdentity
      } as never,
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore,
      databases: databaseRegistry,
      ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
      configFor: vi.fn(async () => ({ enabled: true })),
      enabledFor: vi.fn(async () => true),
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob,
      services: { call: serviceCall as never },
      getGroupMetadataSnapshot
    }, true));

    const handler = registeredCompletionHandler(registerPromptHandler);
    const transport = new MockTransportAdapter();
    const completionLock = {
      flowPromptId: 'prompt-confirm-1',
      purpose: galleryConfirmPurpose(),
      flowSessionId,
      stepId: 'confirmar',
      voterWid: privateChatWid,
      selectedOptions: [{ id: 'yes', label: 'Yes', number: 1 }],
      selectionRule: { minSelections: 1, maxSelections: 1 }
    };

    await expect(handler(completionLock as never, transport))
      .rejects.toThrow('queue temporarily unavailable');

    let batches = database.all<{
      id: string;
      status: string;
      scope_id: string;
      group_wid: string;
      chat_id: string;
      collection_chat_id: string;
      source_kind: string;
      source_ref: string | null;
      deadline_generation: number;
    }>(
      `SELECT id, status, scope_id, group_wid, chat_id, collection_chat_id, source_kind, source_ref, deadline_generation
         FROM gallery_upload_batches`
    );
    expect(batches).toEqual([expect.objectContaining({
      id: `gallery-flow-${flowSessionId}`,
      status: 'collecting',
      scope_id: scopeId,
      group_wid: exactGroupWid,
      chat_id: exactGroupWid,
      collection_chat_id: privateChatWid,
      source_kind: 'community-event',
      source_ref: 'event-cordas-1',
      deadline_generation: 1
    })]);
    expect(batches[0]?.group_wid).not.toBe(siblingGroupWid);
    expect(getDraft(database, scopeId, flowSessionId)).toBeUndefined();
    expect(enqueuePluginJob).toHaveBeenCalledOnce();
    expect(acknowledgePromptLock).not.toHaveBeenCalled();
    expect(transport.sentMessages).toEqual([]);

    // A new runtime discovers the still-locked prompt and replays the same
    // deterministic flow-to-batch transition after the queue becomes healthy.
    await expect(handler(completionLock as never, transport)).resolves.toBe(true);
    batches = database.all<{
      id: string;
      status: string;
      scope_id: string;
      group_wid: string;
      chat_id: string;
      collection_chat_id: string;
      source_kind: string;
      source_ref: string | null;
      deadline_generation: number;
    }>(
      `SELECT id, status, scope_id, group_wid, chat_id, collection_chat_id, source_kind, source_ref, deadline_generation
         FROM gallery_upload_batches`
    );
    expect(batches).toHaveLength(1);

    const enqueued = enqueuePluginJob.mock.calls[1]?.[0] as {
      jobName: string;
      scopeId: string;
      groupId: string;
      groupWid: string;
      runAt: Date;
      payload: { batchId: string; deadlineGeneration: number };
      dedupeKey: string;
    } | undefined;
    expect(enqueued).toMatchObject({
      jobName: PIWIGO_GALLERY_FINALIZE_JOB,
      scopeId,
      groupId: 'managed-group-cordas',
      groupWid: exactGroupWid,
      runAt: new Date('2026-08-03T09:45:00.000Z'),
      payload: {
        batchId: batches[0]?.id,
        deadlineGeneration: 1
      },
      dedupeKey: `${PIWIGO_GALLERY_FINALIZE_JOB}:${batches[0]?.id}:1`
    });
    expect(enqueuePluginJob).toHaveBeenCalledTimes(2);
    expect(serviceCall).toHaveBeenCalledOnce();
    expect(serviceCall).toHaveBeenCalledWith(expect.objectContaining({
      serviceId: 'official.community-events.album-source.v1',
      method: 'resolve',
      scopeId,
      input: { eventId: 'event-cordas-1' }
    }));
    expect(getGroupMetadataSnapshot).not.toHaveBeenCalled();
    expect(translatorForIdentity).toHaveBeenCalledWith('identity-diogo', scopeId);
    expect(transport.sentMessages).toEqual([
      {
        chatId: privateChatWid,
        kind: 'text',
        payload: {
          text: 'Upload collection is active here for Topo & Maré. Send photos/videos in this chat as WhatsApp documents, not normal media. Use /gallery upload when finished, or I will upload automatically 30 minutes after the last accepted document.',
          options: {
            idempotencyKey: `piwigo-gallery:flow:${flowSessionId}:collecting-ready`
          }
        }
      }
    ]);
    expect(acknowledgePromptLock).toHaveBeenCalledOnce();
    expect(registerPromptHandler).toHaveBeenCalledWith(
      galleryConfirmPurpose(),
      expect.any(Function),
      { recoverLocked: true }
    );

    await expect(handler(completionLock as never, transport)).resolves.toBe(false);

    expect(database.get<{ count: number }>('SELECT COUNT(*) AS count FROM gallery_upload_batches'))
      .toEqual({ count: 1 });
    expect(enqueuePluginJob).toHaveBeenCalledTimes(2);
    expect(getGroupMetadataSnapshot).not.toHaveBeenCalled();
    expect(transport.sentMessages).toHaveLength(1);
  });

  it('fails closed and acknowledges a confirmed flow whose identity-bound draft was invalidated', async () => {
    const flowSessionId = 'flow-invalidated-by-identity-migration';
    const scopeId = 'scope-topo-mar';
    const privateChatWid = '351900000001@c.us';
    const databaseRegistry = await migratedRegistry();
    const registerPromptHandler = vi.fn();
    const acknowledgePromptLock = vi.fn(async () => true);
    const flowEngine = {
      register: vi.fn(),
      registerPromptHandler,
      getLockedPromptLock: vi.fn(async () => ({})),
      acknowledgePromptLock,
      getSessionSnapshot: vi.fn(async () => ({
        id: flowSessionId,
        flowType: PIWIGO_GALLERY_UPLOAD_FLOW_TYPE,
        status: 'COMPLETED',
        chatId: privateChatWid,
        conversationChatId: privateChatWid,
        identityId: 'identity-diogo',
        scopeId,
        state: {
          currentStepId: 'confirmar',
          history: ['onde', 'quando', 'com', 'confirmar'],
          data: {
            gallery: {
              copy: {
                where: 'Where did you go?',
                when: 'When was it?',
                with: 'Who was there?',
                confirm: 'Start collecting?',
                yes: 'Yes',
                no: 'No'
              },
              people: [{ id: 4, label: 'Diogo Batista' }],
              eventCandidates: [],
              targetLabel: 'Topo & Maré'
            },
            onde: 'Sintra',
            quando: '03-08-2026',
            com: [4],
            confirmar: ['yes']
          }
        },
        expiresAt: new Date('2026-08-03T10:00:00.000Z')
      }))
    };

    piwigoGalleryPlugin.registerCommands?.(bindHostPluginJobs({
      router: { register: vi.fn() } as never,
      permissions: {} as never,
      config: galleryAppConfig() as never,
      flowEngine: flowEngine as never,
      queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
      i18n: {
        getDefaultLocale: () => 'en',
        translator: () => translatePiwigoMessage,
        translatorForIdentity: vi.fn(async () => translatePiwigoMessage)
      } as never,
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      manifest: piwigoGalleryPlugin.manifest,
      dataStore: new MemoryPluginDataStore(),
      databases: databaseRegistry,
      ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
      configFor: vi.fn(async () => ({ enabled: true })),
      enabledFor: vi.fn(async () => true),
      setConfig: vi.fn(async () => undefined),
      enqueuePluginJob: vi.fn(async () => undefined)
    }, true));

    const handler = registeredCompletionHandler(registerPromptHandler);
    const transport = new MockTransportAdapter();
    await expect(handler({
      flowPromptId: 'prompt-invalidated',
      purpose: galleryConfirmPurpose(),
      flowSessionId,
      stepId: 'confirmar',
      voterWid: privateChatWid,
      selectedOptions: [{ id: 'yes', label: 'Yes', number: 1 }],
      selectionRule: { minSelections: 1, maxSelections: 1 }
    } as never, transport)).resolves.toBe(true);

    expect(acknowledgePromptLock).toHaveBeenCalledWith('prompt-invalidated');
    expect(transport.sentMessages).toEqual([{
      chatId: privateChatWid,
      kind: 'text',
      payload: {
        text: piwigoGalleryMessages['official.piwigo-gallery.flowInvalid'],
        options: {
          idempotencyKey: `piwigo-gallery:flow:${flowSessionId}:missing-identity-state`
        }
      }
    }]);
    expect(galleryDatabase(databaseRegistry).get<{ count: number }>(
      'SELECT COUNT(*) AS count FROM gallery_upload_batches'
    )).toEqual({ count: 0 });
  });

  async function migratedRegistry(): Promise<PluginDatabaseRegistry> {
    const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-gallery-completion-'));
    roots.push(rootDir);
    const options = {
      rootDir,
      whatsAppAccountId: 'account-diogo',
      pluginId: PIWIGO_GALLERY_PLUGIN_ID,
      declarations: piwigoGalleryDatabases,
      packageDir: path.resolve('.cache/official-plugin-tests/piwigo-gallery/src'),
      operatorMigrationApprovals: [PIWIGO_GALLERY_SUBJECT_CUTOVER_APPROVAL]
    };
    await migratePluginDatabases(options);
    const registry = createPluginDatabaseRegistry(options);
    registries.push(registry);
    return registry;
  }
});

function registeredCompletionHandler(registerPromptHandler: ReturnType<typeof vi.fn>): FlowPromptLockHandler {
  const registration = registerPromptHandler.mock.calls.find(([purpose]) => purpose === galleryConfirmPurpose());
  expect(registration, `Expected a completion handler for ${galleryConfirmPurpose()}`).toBeDefined();
  return registration?.[1] as FlowPromptLockHandler;
}

function translatePiwigoMessage(key: string, params: Record<string, unknown> = {}): string {
  return (piwigoGalleryMessages[key] ?? key)
    .replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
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
