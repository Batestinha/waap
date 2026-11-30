import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceConnectorCatalogV2Schema,
  WorkspaceConnectorDeliveryV2Schema,
  WorkspaceConnectorInvocationResultV2Schema,
  WorkspaceConnectorInvocationV2Schema,
  WorkspaceConnectorScopeDirectoryReceiptV2Schema,
  WorkspaceConnectorScopeDirectoryReplaceV2Schema,
  workspaceConnectorCatalogDigestPreimage,
  workspaceConnectorInteractionIssues
} from '../packages/workspace-connector-contracts/src';

const fixture = async (name: string): Promise<unknown> => JSON.parse(await readFile(
  path.resolve('packages/workspace-connector-contracts/fixtures/v2', name),
  'utf8'
));

describe('workspace connector v2 contract', () => {
  it('parses the pinned known-answer fixtures and binds the catalog digest', async () => {
    const catalog = WorkspaceConnectorCatalogV2Schema.parse(await fixture('catalog.json'));
    expect(createHash('sha256').update(workspaceConnectorCatalogDigestPreimage(catalog)).digest('hex'))
      .toBe(catalog.digestSha256);
    expect(WorkspaceConnectorInvocationV2Schema.parse(await fixture('invocation.json')).scopeId)
      .toBe('scope-a');
    expect(WorkspaceConnectorDeliveryV2Schema.parse(await fixture('delivery.json')).action.kind)
      .toBe('media');
  });

  it('rejects duplicate namespaces, capability drift, and mismatched scope evidence', async () => {
    const catalog = WorkspaceConnectorCatalogV2Schema.parse(await fixture('catalog.json'));
    expect(() => WorkspaceConnectorCatalogV2Schema.parse({
      ...catalog,
      aliases: [...catalog.aliases, catalog.aliases[0]]
    })).toThrow(/namespaces must be unique/u);
    expect(() => WorkspaceConnectorCatalogV2Schema.parse({
      ...catalog,
      ambientTriggers: [{ ...catalog.ambientTriggers[0], capabilityId: 'missing' }]
    })).toThrow(/ambient capability/u);

    const invocation = await fixture('invocation.json') as Record<string, unknown>;
    expect(() => WorkspaceConnectorInvocationV2Schema.parse({
      ...invocation,
      scopeEvidence: {
        ...(invocation.scopeEvidence as Record<string, unknown>),
        scopeId: 'scope-b'
      }
    })).toThrow(/bind the invocation scope/u);
  });

  it('requires sessions for media collection and validates delivery sequence ordering', async () => {
    expect(WorkspaceConnectorInvocationResultV2Schema.parse({
      protocolVersion: 2,
      invocationId: 'ambient-event-suppressed',
      actions: [{ kind: 'noop' }]
    }).actions).toEqual([{ kind: 'noop' }]);

    expect(() => WorkspaceConnectorInvocationResultV2Schema.parse({
      protocolVersion: 2,
      invocationId: 'invocation-1',
      actions: [{
        kind: 'request_media',
        route: { kind: 'origin' },
        prompt: 'Send files',
        acceptedMessageKinds: ['document'],
        acceptedMimeTypes: ['image/jpeg'],
        maximumFileBytes: 1024,
        maximumFiles: 10,
        collectionMode: 'append_until_finalize'
      }]
    })).toThrow(/expiring session/u);

    expect(WorkspaceConnectorInvocationResultV2Schema.parse({
      protocolVersion: 2,
      invocationId: 'gallery-account-handoff',
      session: {
        sessionId: 'gallery-account-handoff-session',
        expiresAt: '2026-08-30T12:10:00.000Z',
        continuationCapabilityId: 'account.registration.v1'
      },
      actions: [{ kind: 'noop' }]
    }).session).toMatchObject({
      continuationCapabilityId: 'account.registration.v1'
    });

    const delivery = await fixture('delivery.json') as Record<string, unknown>;
    expect(() => WorkspaceConnectorDeliveryV2Schema.parse({
      ...delivery,
      sequence: { sequenceId: 'album-7', index: 2, total: 2 }
    })).toThrow(/less than total/u);
  });

  it('parses declared alias interactions and keeps them strict', async () => {
    const catalog = WorkspaceConnectorCatalogV2Schema.parse(await fixture('catalog-interaction.json'));
    expect(createHash('sha256').update(workspaceConnectorCatalogDigestPreimage(catalog)).digest('hex'))
      .toBe(catalog.digestSha256);
    expect(catalog.aliases.map((alias) => [alias.namespace, alias.interaction])).toEqual([
      ['gallery', { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' }],
      ['register', { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' }]
    ]);
    expect(WorkspaceConnectorCatalogV2Schema.parse(await fixture('catalog.json')).aliases[0]!.interaction)
      .toBeUndefined();

    const alias = catalog.aliases[0]!;
    expect(() => WorkspaceConnectorCatalogV2Schema.parse({
      ...catalog,
      aliases: [{ ...alias, interaction: { ...alias.interaction, fallback: 'origin' } }]
    })).toThrow(/unrecognized/iu);
    expect(() => WorkspaceConnectorCatalogV2Schema.parse({
      ...catalog,
      aliases: [{ ...alias, interaction: { ...alias.interaction, kind: 'later' } }]
    })).toThrow(/kind/u);
  });

  it('holds a declared alias to fallback none, and an immediate one to asking nothing', () => {
    const guided = { kind: 'guided', conversationAudience: 'requester', resultAudience: 'requester' } as const;
    const immediate = { kind: 'immediate', conversationAudience: 'invoking_chat', resultAudience: 'invoking_chat' } as const;
    const response = (actions: unknown[], session?: unknown) => WorkspaceConnectorInvocationResultV2Schema.parse({
      protocolVersion: 2, invocationId: 'invocation-1', actions, ...(session ? { session } : {})
    });
    const reply = (route: unknown) => ({ kind: 'reply', route, text: 'Done' });
    const question = {
      kind: 'choice', route: { kind: 'actor_private', fallback: 'none' }, prompt: 'Which album?',
      choices: [{ id: 'a', label: 'A' }]
    };
    const media = {
      kind: 'request_media', route: { kind: 'current' }, prompt: 'Send files', acceptedMessageKinds: ['image'],
      acceptedMimeTypes: ['image/jpeg'], maximumFileBytes: 1024, maximumFiles: 10, collectionMode: 'single_batch'
    };
    const session = { sessionId: 'session-1', expiresAt: '2026-11-30T12:00:00.000Z' };

    expect(workspaceConnectorInteractionIssues(undefined, response([reply({ kind: 'actor_private', fallback: 'origin' })])))
      .toEqual([]);
    expect(workspaceConnectorInteractionIssues(guided, response([
      reply({ kind: 'actor_private', fallback: 'current' }), question, reply({ kind: 'actor_private', fallback: 'origin' })
    ]))).toEqual([
      { path: ['actions', 0, 'route', 'fallback'], message: 'a declared alias routes actor_private with fallback "none"' },
      { path: ['actions', 2, 'route', 'fallback'], message: 'a declared alias routes actor_private with fallback "none"' }
    ]);
    expect(workspaceConnectorInteractionIssues(guided, response([
      question, media, reply({ kind: 'origin' }), reply({ kind: 'scope_chat', scopeId: 'scope-a', chatId: 'group-a' }), { kind: 'noop' }
    ], session))).toEqual([]);
    expect(workspaceConnectorInteractionIssues(immediate, response([question, media], session)).map((issue) => issue.path))
      .toEqual([['actions', 0, 'kind'], ['actions', 1, 'kind'], ['session']]);
    expect(workspaceConnectorInteractionIssues(immediate, response([reply({ kind: 'current' }), { kind: 'noop' }])))
      .toEqual([]);
  });

  it('binds a scope-directory receipt to one exact replacement generation', () => {
    expect(WorkspaceConnectorScopeDirectoryReplaceV2Schema.parse({
      protocolVersion: 2,
      installationId: 'wabp-primary',
      generation: 3,
      payloadSha256: 'd'.repeat(64),
      idempotencyKey: `scope-directory:wabp-primary:3:${'d'.repeat(64)}`,
      scopes: [{
        scopeId: 'scope-1',
        label: 'Lisbon community',
        chats: [{ chatId: 'gallery@g.us', label: 'Gallery', kind: 'group' }]
      }]
    }).generation).toBe(3);
    expect(WorkspaceConnectorScopeDirectoryReceiptV2Schema.parse({
      protocolVersion: 2,
      installationId: 'wabp-primary',
      acceptedGeneration: 3,
      payloadSha256: 'd'.repeat(64),
      appliedAt: '2026-08-26T12:00:00.000Z'
    }).acceptedGeneration).toBe(3);
  });
});
