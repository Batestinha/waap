import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginMessageEvent } from '../src/platform/pluginRuntime/types';
import { handleWorkspaceSessionMessage } from '../src/plugins/official/workspace-connector/hooks';
import { workspaceConnectorManifest } from '../src/plugins/official/workspace-connector/manifest';
import {
  findWorkspaceMediaSession,
  rememberWorkspaceSession,
  rememberWorkspaceSessionV2,
  reserveWorkspaceMediaFile
} from '../src/plugins/official/workspace-connector/mediaSessions';
import { testMessageActor } from './identityAddressTestDouble';
import {
  MemoryPluginDataStore,
  normalizedMessage,
  runtimeContext
} from './platform/plugins/official/testUtils';

const catalogDigestSha256 = 'a'.repeat(64);
const expiresAt = '2099-01-01T00:00:00.000Z';
const actor = { identityId: 'identity-workspace-user', displayName: 'Workspace user' };

describe('Workspace connector sessions', () => {
  it('continues a numbered choice with the original catalog and identity binding', async () => {
    const dataStore = new MemoryPluginDataStore();
    await remember(dataStore, [{
      kind: 'choice',
      prompt: 'Choose one',
      choices: [{ id: 'choice-a', label: 'Alpha' }, { id: 'choice-b', label: 'Beta' }]
    }]);
    const continueSession = vi.fn().mockResolvedValue({
      protocolVersion: 1,
      invocationId: 'continuation-1',
      actions: [{ kind: 'complete', text: 'Beta selected.' }]
    });
    const context = testContext(dataStore);

    await expect(handleWorkspaceSessionMessage(
      context,
      sessionClient({ continueSession }),
      'wabp-primary',
      messageEvent({ body: '2', id: 'choice-message-1' })
    )).resolves.toEqual([expect.objectContaining({ text: 'Beta selected.' })]);

    expect(continueSession).toHaveBeenCalledWith(expect.objectContaining({
      installationId: 'wabp-primary',
      catalogRevision: 7,
      catalogDigestSha256,
      capabilityId: 'documents.submit.v1',
      scopeId: 'scope-1',
      chatId: 'group@g.us',
      actor,
      input: { kind: 'choice', choiceId: 'choice-b' }
    }));
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us'))
      .resolves.toBeUndefined();
  });

  it('keeps the active session when a choice reply is invalid', async () => {
    const dataStore = new MemoryPluginDataStore();
    await remember(dataStore, [{
      kind: 'choice',
      prompt: 'Choose one',
      choices: [{ id: 'choice-a', label: 'Alpha' }]
    }]);
    const client = sessionClient();

    await expect(handleWorkspaceSessionMessage(
      testContext(dataStore),
      client,
      'wabp-primary',
      messageEvent({ body: '9', id: 'choice-message-invalid' })
    )).resolves.toEqual([expect.objectContaining({
      text: expect.stringContaining('numbered choices')
    })]);

    expect(client.continueSession).not.toHaveBeenCalled();
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us'))
      .resolves.toMatchObject({ sessionId: 'session-1' });
  });

  it('rejects media after the Workspace-declared maximum file count', async () => {
    const dataStore = new MemoryPluginDataStore();
    await remember(dataStore, [{
      kind: 'request_media',
      prompt: 'Send one image',
      acceptedMimeTypes: ['image/*'],
      maximumFileBytes: 1_024,
      maximumFiles: 1
    }]);
    const session = await findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us');
    expect(session).toBeDefined();
    await reserveWorkspaceMediaFile(dataStore, session!, 'first-media-message');
    const deleteMedia = vi.fn().mockResolvedValue(undefined);
    const context = testContext(dataStore, {
      stageMessage: vi.fn().mockResolvedValue({
        ok: true,
        media: {
          id: 'staged-media-2',
          pluginId: workspaceConnectorManifest.pluginId,
          messageId: 'second-media-message',
          filename: 'second.jpg',
          mimeType: 'image/jpeg',
          sizeBytes: 4,
          sha256: createHash('sha256').update('test').digest('hex'),
          createdAt: '2026-08-25T00:00:00.000Z'
        }
      }),
      read: vi.fn(),
      delete: deleteMedia
    });
    const client = sessionClient();

    await expect(handleWorkspaceSessionMessage(
      context,
      client,
      'wabp-primary',
      messageEvent({
        id: 'second-media-message',
        body: '',
        hasMedia: true,
        mediaMimeType: 'image/jpeg',
        media: { mimeType: 'image/jpeg', sizeBytes: 4 }
      })
    )).resolves.toEqual([expect.objectContaining({
      text: expect.stringContaining('maximum number of files')
    })]);

    expect(deleteMedia).toHaveBeenCalledWith('staged-media-2');
    expect(client.requestMediaGrant).not.toHaveBeenCalled();
  });

  it('enforces a v2 document-only request using the normalized WhatsApp message kind', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberWorkspaceSessionV2({
      store: dataStore,
      result: {
        protocolVersion: 2,
        invocationId: 'invocation-v2',
        session: { sessionId: 'session-v2', expiresAt },
        actions: [{
          kind: 'request_media',
          route: { kind: 'current' },
          prompt: 'Send original files',
          acceptedMessageKinds: ['document'],
          acceptedMimeTypes: ['image/*'],
          maximumFileBytes: 10_000,
          maximumFiles: 100,
          collectionMode: 'append_until_finalize'
        }]
      },
      actorIdentityId: actor.identityId,
      actor,
      actorPrivateChatId: '351911111111@c.us',
      actorMentionWid: '351911111111@c.us',
      scopeId: 'scope-1',
      origin: { chatId: 'group@g.us', surface: 'group' },
      groupWid: 'group@g.us',
      scopeEvidence: {
        kind: 'group_membership',
        scopeId: 'scope-1',
        groupChatId: 'group@g.us',
        actorIsCurrentMember: true,
        checkedAt: '2026-08-25T00:00:00.000Z'
      },
      capabilityId: 'gallery.upload.v2',
      catalogRevision: 8,
      catalogDigestSha256,
      locale: 'en',
      mediaChatId: 'group@g.us'
    });
    const requestMediaGrantV2 = vi.fn();

    await expect(handleWorkspaceSessionMessage(
      testContext(dataStore),
      sessionClient({ requestMediaGrantV2 }),
      'wabp-primary',
      messageEvent({
        id: 'compressed-image-message',
        type: 'image',
        body: '',
        hasMedia: true,
        mediaMimeType: 'image/jpeg',
        media: { mimeType: 'image/jpeg', sizeBytes: 4 }
      })
    )).resolves.toEqual([expect.objectContaining({
      text: expect.stringContaining('as a document')
    })]);

    expect(requestMediaGrantV2).not.toHaveBeenCalled();
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us'))
      .resolves.toMatchObject({ schemaVersion: 2, sessionId: 'session-v2' });
  });
});

async function remember(
  store: MemoryPluginDataStore,
  actions: Parameters<typeof rememberWorkspaceSession>[0]['result']['actions']
): Promise<void> {
  await rememberWorkspaceSession({
    store,
    result: {
      protocolVersion: 1,
      invocationId: 'invocation-1',
      sessionId: 'session-1',
      sessionExpiresAt: expiresAt,
      actions
    },
    actorIdentityId: actor.identityId,
    actor,
    scopeId: 'scope-1',
    chatId: 'group@g.us',
    groupWid: 'group@g.us',
    capabilityId: 'documents.submit.v1',
    catalogRevision: 7,
    catalogDigestSha256,
    surface: 'group',
    locale: 'en'
  });
}

function testContext(
  dataStore: MemoryPluginDataStore,
  mediaStore?: PluginRuntimeContext['mediaStore']
): PluginRuntimeContext {
  return {
    ...runtimeContext({
      pluginId: workspaceConnectorManifest.pluginId,
      manifest: workspaceConnectorManifest,
      dataStore
    }),
    logger: {
      warn: vi.fn(),
      info: vi.fn(),
      debug: vi.fn(),
      error: vi.fn(),
      fatal: vi.fn(),
      trace: vi.fn(),
      silent: vi.fn(),
      level: 'silent'
    } as unknown as Logger,
    ...(mediaStore ? { mediaStore } : {})
  };
}

function messageEvent(
  overrides: Parameters<typeof normalizedMessage>[0] = {}
): PluginMessageEvent {
  return {
    pluginId: workspaceConnectorManifest.pluginId,
    scopeId: 'scope-1',
    groupId: 'group-1',
    groupWid: 'group@g.us',
    managementMode: 'MANAGE',
    receivedAt: new Date('2026-08-25T00:00:00.000Z'),
    message: normalizedMessage(overrides),
    actor: testMessageActor('351911111111@c.us', undefined, {
      identityId: actor.identityId,
      displayName: actor.displayName
    }),
    actorIdentityId: actor.identityId,
    actorWid: '351911111111@c.us',
    isCommandLike: false,
    mentionsBot: false
  };
}

function sessionClient(overrides: {
  continueSession?: ReturnType<typeof vi.fn>;
  continueSessionV2?: ReturnType<typeof vi.fn>;
  requestMediaGrantV2?: ReturnType<typeof vi.fn>;
  uploadGrantedMediaV2?: ReturnType<typeof vi.fn>;
} = {}) {
  return {
    continueSession: overrides.continueSession ?? vi.fn(),
    requestMediaGrant: vi.fn(),
    uploadGrantedMedia: vi.fn(),
    ...(overrides.continueSessionV2 ? { continueSessionV2: overrides.continueSessionV2 } : {}),
    ...(overrides.requestMediaGrantV2 ? { requestMediaGrantV2: overrides.requestMediaGrantV2 } : {}),
    ...(overrides.uploadGrantedMediaV2 ? { uploadGrantedMediaV2: overrides.uploadGrantedMediaV2 } : {})
  };
}
