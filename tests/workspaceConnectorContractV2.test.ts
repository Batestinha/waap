import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import {
  WorkspaceConnectorCatalogV2Schema,
  WorkspaceConnectorDeliveryV2Schema,
  WorkspaceConnectorInvocationResultV2Schema,
  WorkspaceConnectorInvocationV2Schema,
  workspaceConnectorCatalogDigestPreimage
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

    const delivery = await fixture('delivery.json') as Record<string, unknown>;
    expect(() => WorkspaceConnectorDeliveryV2Schema.parse({
      ...delivery,
      sequence: { sequenceId: 'album-7', index: 2, total: 2 }
    })).toThrow(/less than total/u);
  });
});
