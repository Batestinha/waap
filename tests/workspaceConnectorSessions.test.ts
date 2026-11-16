import { createHash } from 'node:crypto';
import type { Logger } from 'pino';
import { describe, expect, it, vi } from 'vitest';
import type { PluginRuntimeContext } from '../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginCommandContext, PluginMessageEvent } from '../src/platform/pluginRuntime/types';
import { registerWorkspaceConnectorCancellations } from '../.cache/official-plugin-tests/workspace-connector/src/cancellations';
import {
  handleWorkspaceSessionMessage,
  handleWorkspaceSessionTimer
} from '../.cache/official-plugin-tests/workspace-connector/src/hooks';
import { workspaceConnectorManifest } from '../.cache/official-plugin-tests/workspace-connector/src/manifest';
import {
  findWorkspaceMediaSession,
  rememberWorkspaceSession,
  rememberWorkspaceSessionV2,
  reserveWorkspaceMediaFile
} from '../.cache/official-plugin-tests/workspace-connector/src/mediaSessions';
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

  it('keeps the originating capability while routing v2 continuations to the first validated target', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      actions: [{
        kind: 'choice',
        route: { kind: 'actor_private', fallback: 'none' },
        prompt: 'Choose an account path',
        choices: [{ id: 'create', label: 'Create account' }]
      }]
    });
    const continueSessionV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      invocationId: 'registration-continuation',
      session: { sessionId: 'session-v2', expiresAt },
      actions: [{ kind: 'reply', route: { kind: 'current' }, text: 'Continuing setup.' }]
    });

    await expect(handleWorkspaceSessionMessage(
      testContext(dataStore),
      sessionClient({ continueSessionV2 }),
      'wabp-primary',
      messageEvent({
        id: 'registration-choice',
        chatId: '351911111111@c.us',
        context: 'private',
        body: '1'
      })
    )).resolves.toEqual([expect.objectContaining({ text: 'Continuing setup.' })]);

    expect(continueSessionV2).toHaveBeenCalledWith(expect.objectContaining({
      capabilityId: 'account.registration.v1',
      sessionId: 'session-v2',
      input: { kind: 'choice', choiceId: 'create' }
    }));
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, '351911111111@c.us'))
      .resolves.toMatchObject({
        capabilityId: 'workspace.gallery.upload.v2',
        continuationCapabilityId: 'account.registration.v1'
      });
  });

  it('continues legacy v2 sessions without handoff fields under their originating capability', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberV2(dataStore, { omitCapabilitySnapshots: true });
    const continueSessionV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      invocationId: 'legacy-compatible-continuation',
      session: { sessionId: 'session-v2', expiresAt },
      actions: [{ kind: 'reply', route: { kind: 'current' }, text: 'Continue.' }]
    });

    await handleWorkspaceSessionMessage(
      testContext(dataStore),
      sessionClient({ continueSessionV2 }),
      'wabp-primary',
      messageEvent({ id: 'legacy-compatible-text', body: 'continue', chatId: '351911111111@c.us', context: 'private' })
    );

    expect(continueSessionV2).toHaveBeenCalledWith(expect.objectContaining({
      capabilityId: 'workspace.gallery.upload.v2'
    }));
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, '351911111111@c.us'))
      .resolves.not.toHaveProperty('continuationCapabilityId');
  });

  it('fails closed when a v2 session changes its locked continuation target', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      actions: [{ kind: 'reply', route: { kind: 'current' }, text: 'Setup started.' }]
    });
    const continueSessionV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      invocationId: 'drifted-continuation',
      session: {
        sessionId: 'session-v2',
        expiresAt,
        continuationCapabilityId: 'account.recovery.v1'
      },
      actions: [{ kind: 'reply', route: { kind: 'current' }, text: 'Unsafe drift.' }]
    });

    await expect(handleWorkspaceSessionMessage(
      testContext(dataStore),
      sessionClient({ continueSessionV2 }),
      'wabp-primary',
      messageEvent({ id: 'registration-text', body: 'continue', chatId: '351911111111@c.us', context: 'private' })
    )).resolves.toEqual([expect.objectContaining({
      text: expect.stringContaining('temporarily unavailable')
    })]);
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us'))
      .resolves.toMatchObject({ continuationCapabilityId: 'account.registration.v1' });
  });

  it('rejects undeclared, non-interactive, and scope-disallowed continuation targets', async () => {
    const dataStore = new MemoryPluginDataStore();
    await expect(rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      authenticatedInteractiveCapabilityIds: ['workspace.gallery.upload.v2'],
      scopeAllowedCapabilityIds: ['workspace.gallery.upload.v2', 'account.registration.v1']
    })).rejects.toThrow(/interactive and allowed/u);
    await expect(rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      authenticatedInteractiveCapabilityIds: ['workspace.gallery.upload.v2', 'account.registration.v1'],
      scopeAllowedCapabilityIds: ['workspace.gallery.upload.v2']
    })).rejects.toThrow(/interactive and allowed/u);
    await expect(findWorkspaceMediaSession(dataStore, actor.identityId, 'group@g.us'))
      .resolves.toBeUndefined();
  });

  it('binds v2 media grants to the validated continuation target', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      mediaChatId: 'group@g.us',
      actions: [{
        kind: 'request_media',
        route: { kind: 'current' },
        prompt: 'Send one document',
        acceptedMessageKinds: ['document'],
        acceptedMimeTypes: ['image/jpeg'],
        maximumFileBytes: 1_024,
        maximumFiles: 1,
        collectionMode: 'single_batch'
      }]
    });
    const bytes = Buffer.from('media');
    const staged = {
      id: 'staged-v2-media',
      pluginId: workspaceConnectorManifest.pluginId,
      messageId: 'registration-document',
      filename: 'identity.jpg',
      mimeType: 'image/jpeg',
      sizeBytes: bytes.length,
      sha256: createHash('sha256').update(bytes).digest('hex'),
      createdAt: '2026-08-25T00:00:00.000Z'
    };
    const requestMediaGrantV2 = vi.fn().mockRejectedValue(new Error('remote unavailable'));

    await expect(handleWorkspaceSessionMessage(
      testContext(dataStore, {
        stageMessage: vi.fn().mockResolvedValue({ ok: true, media: staged }),
        read: vi.fn().mockResolvedValue({ media: staged, buffer: bytes }),
        delete: vi.fn().mockResolvedValue(undefined)
      }),
      sessionClient({ requestMediaGrantV2, uploadGrantedMediaV2: vi.fn() }),
      'wabp-primary',
      messageEvent({
        id: 'registration-document',
        type: 'document',
        body: '',
        hasMedia: true,
        mediaMimeType: 'image/jpeg',
        media: { mimeType: 'image/jpeg', sizeBytes: bytes.length, filename: 'identity.jpg' }
      })
    )).resolves.toEqual([expect.objectContaining({
      text: expect.stringContaining('could not accept')
    })]);
    expect(requestMediaGrantV2).toHaveBeenCalledWith(expect.objectContaining({
      capabilityId: 'account.registration.v1',
      sessionId: 'session-v2'
    }));
  });

  it('routes timer continuations to the validated continuation target', async () => {
    const dataStore = new MemoryPluginDataStore();
    const timer = { timerId: 'registration-timeout', fireAt: '2098-12-31T23:59:00.000Z' };
    await rememberV2(dataStore, {
      continuationCapabilityId: 'account.registration.v1',
      timer
    });
    const continueSessionV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      invocationId: 'registration-timer',
      actions: [{ kind: 'complete', route: { kind: 'actor_private', fallback: 'none' }, text: 'Expired.' }]
    });

    await handleWorkspaceSessionTimer(
      testContext(dataStore),
      sessionClient({ continueSessionV2 }),
      'wabp-primary',
      {
        pluginId: workspaceConnectorManifest.pluginId,
        scopeId: 'scope-1',
        groupWid: 'group@g.us',
        receivedAt: new Date('2026-08-25T00:00:00.000Z'),
        runAt: new Date(timer.fireAt),
        jobName: 'workspace-connector.session-timer',
        payload: {
          sessionId: 'session-v2',
          actorIdentityId: actor.identityId,
          timerId: timer.timerId
        }
      }
    );

    expect(continueSessionV2).toHaveBeenCalledWith(expect.objectContaining({
      capabilityId: 'account.registration.v1',
      input: expect.objectContaining({ kind: 'timer', timerId: timer.timerId })
    }));
  });

  it('routes cancellation to the validated continuation target', async () => {
    const dataStore = new MemoryPluginDataStore();
    await rememberV2(dataStore, { continuationCapabilityId: 'account.registration.v1' });
    const continueSessionV2 = vi.fn().mockResolvedValue({
      protocolVersion: 2,
      invocationId: 'registration-cancel',
      actions: [{ kind: 'complete', route: { kind: 'current' }, text: 'Cancelled.' }]
    });
    const cancellation = registerWorkspaceConnectorCancellations(
      cancellationContext(dataStore),
      () => ({ continueSessionV2 })
    )[0]!;

    await expect(cancellation.cancel({
      message: normalizedMessage({
        id: 'registration-cancel-message',
        chatId: '351911111111@c.us',
        context: 'private',
        body: '/cancel'
      }),
      actor: testMessageActor('351911111111@c.us', undefined, {
        identityId: actor.identityId,
        displayName: actor.displayName
      }),
      actorIdentityId: actor.identityId,
      actorWid: '351911111111@c.us',
      scopeIds: ['scope-1'],
      cancelledFlows: []
    })).resolves.toMatchObject({ cancelled: true, text: 'Cancelled.' });
    expect(continueSessionV2).toHaveBeenCalledWith(expect.objectContaining({
      capabilityId: 'account.registration.v1',
      input: { kind: 'cancel', reason: 'user' }
    }));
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

async function rememberV2(
  store: MemoryPluginDataStore,
  input: {
    continuationCapabilityId?: string | undefined;
    actions?: Parameters<typeof rememberWorkspaceSessionV2>[0]['result']['actions'] | undefined;
    authenticatedInteractiveCapabilityIds?: string[] | undefined;
    scopeAllowedCapabilityIds?: string[] | undefined;
    omitCapabilitySnapshots?: boolean | undefined;
    mediaChatId?: string | undefined;
    timer?: { timerId: string; fireAt: string } | undefined;
  } = {}
) {
  return rememberWorkspaceSessionV2({
    store,
    result: {
      protocolVersion: 2,
      invocationId: 'gallery-invocation',
      session: {
        sessionId: 'session-v2',
        expiresAt,
        ...(input.continuationCapabilityId
          ? { continuationCapabilityId: input.continuationCapabilityId }
          : {}),
        ...(input.timer ? { timer: input.timer } : {})
      },
      actions: input.actions ?? [{ kind: 'reply', route: { kind: 'current' }, text: 'Ready.' }]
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
    capabilityId: 'workspace.gallery.upload.v2',
    catalogRevision: 8,
    catalogDigestSha256,
    ...(input.omitCapabilitySnapshots ? {} : {
      authenticatedInteractiveCapabilityIds: input.authenticatedInteractiveCapabilityIds
        ?? ['workspace.gallery.upload.v2', 'account.registration.v1'],
      scopeAllowedCapabilityIds: input.scopeAllowedCapabilityIds
        ?? ['workspace.gallery.upload.v2', 'account.registration.v1']
    }),
    locale: 'en',
    ...(input.mediaChatId ? { mediaChatId: input.mediaChatId } : {})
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
    currentMemberIdentityIdsForScope: vi.fn().mockResolvedValue([actor.identityId]),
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

function cancellationContext(dataStore: MemoryPluginDataStore): PluginCommandContext {
  const base = testContext(dataStore);
  return {
    ...base,
    config: {
      ...base.config,
      WORKSPACE_CONNECTOR_BASE_URL: 'https://workspace.example',
      WORKSPACE_CONNECTOR_OIDC_ISSUER: 'https://identity.example/realms/workspace',
      WORKSPACE_CONNECTOR_OIDC_AUDIENCE: 'workspace-api',
      WORKSPACE_CONNECTOR_OIDC_CLIENT_ID: 'wabp',
      WORKSPACE_CONNECTOR_INSTALLATION_ID: 'wabp-primary',
      workspaceConnectorOidcClientSecret: 'test-client-secret'
    }
  } as unknown as PluginCommandContext;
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
