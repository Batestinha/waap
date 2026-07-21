import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { CommandRouter } from '../../../../src/adminBot/router/commandRouter';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import type { PluginMediaStore } from '../../../../src/platform/pluginRuntime/runtime/pluginMediaStore';
import type { NormalizedMessage } from '../../../../src/platform/transport/transportTypes';
import { MockTransportAdapter } from '../../../../src/platform/transport/transportTypes';
import { registerClimbingGuideCommands } from '../../../../src/plugins/official/climbing-guide/commands';
import {
  climbingGuideDatabases,
  climbingGuideManifest,
  CLIMBING_GUIDE_PLUGIN_ID
} from '../../../../src/plugins/official/climbing-guide/manifest';
import { parseClimbingImportDocument } from '../../../../src/plugins/official/climbing-guide/importSchema';
import {
  addAlias,
  catalogStats,
  findApproach,
  findCrag,
  findLine,
  findSector,
  importCatalog,
  listSectors,
  nearbyCrags,
  searchCrags,
  searchLines,
  searchSectors
} from '../../../../src/plugins/official/climbing-guide/store';

describe('official.climbing-guide', () => {
  it('imports climbing-guide JSON into its plugin database and searches catalog entries', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'climbing-guide-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: CLIMBING_GUIDE_PLUGIN_ID,
        declarations: climbingGuideDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/climbing-guide')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: CLIMBING_GUIDE_PLUGIN_ID,
        declarations: climbingGuideDatabases
      });
      try {
        const db = registry.open('catalog');
        const document = parseClimbingImportDocument({
          source: {
            kind: 'local-json',
            name: 'Local topo',
            license: 'private',
            attribution: 'Local climbers'
          },
          crags: [{
            name: 'Granite Hill',
            country: 'PT',
            region: 'Lisbon',
            latitude: 38.7,
            longitude: -9.1,
            approach: 'Walk uphill from the old quarry.',
            sectors: [{
              name: 'Main Wall',
              approach: 'Follow cairns for 10 minutes.',
              lines: [{
                name: 'Evening Arete',
                kind: 'boulder',
                grade: '6C',
                description: 'Sharp arete on the right side.',
                approach: 'Same as Main Wall.'
              }]
            }]
          }]
        });

        expect(importCatalog(db, document, 'test')).toMatchObject({ crags: 1, sectors: 1, lines: 1 });
        expect(catalogStats(db)).toEqual({ sources: 1, crags: 1, sectors: 1, lines: 1 });
        expect(searchCrags(db, 'granite lisbon', 5).map((crag) => crag.name)).toEqual(['Granite Hill']);
        expect(searchLines(db, 'arete 6c', 5).map((line) => line.name)).toEqual(['Evening Arete']);
        expect(searchSectors(db, 'main cairns', 5).map((sector) => sector.name)).toEqual(['Main Wall']);
        expect(listSectors(db, 'granite hill', 5).map((sector) => sector.name)).toEqual(['Main Wall']);
        expect(findSector(db, 'Granite Hill / Main Wall')?.approach).toBe('Follow cairns for 10 minutes.');
        expect(nearbyCrags(db, 38.71, -9.11, 5, 5).map((crag) => crag.name)).toEqual(['Granite Hill']);
        expect(addAlias(db, 'crag', 'Granite Hill', 'Old Quarry')).toMatchObject({ kind: 'created' });
        expect(addAlias(db, 'sector', 'Main Wall', 'Cairn Wall')).toMatchObject({ kind: 'created' });
        expect(addAlias(db, 'line', 'Evening Arete', 'Sunset Arete')).toMatchObject({ kind: 'created' });
        expect(findCrag(db, 'Old Quarry')?.name).toBe('Granite Hill');
        expect(findSector(db, 'Cairn Wall')?.name).toBe('Main Wall');
        expect(findLine(db, 'Sunset Arete')?.name).toBe('Evening Arete');
        expect(searchCrags(db, 'Old Quarry', 5).map((crag) => crag.name)).toEqual(['Granite Hill']);
        expect(searchSectors(db, 'Cairn Wall', 5).map((sector) => sector.name)).toEqual(['Main Wall']);
        expect(searchLines(db, 'Sunset Arete', 5).map((line) => line.name)).toEqual(['Evening Arete']);
        expect(findCrag(db, 'Granite Hill')?.approach).toBe('Walk uphill from the old quarry.');
        expect(findLine(db, 'Evening Arete')?.grade).toBe('6C');
        expect(findApproach(db, 'Main Wall')?.text).toBe('Follow cairns for 10 minutes.');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });

  it('imports a replied JSON document through command media staging', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'climbing-guide-doc-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: CLIMBING_GUIDE_PLUGIN_ID,
        declarations: climbingGuideDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/climbing-guide')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        whatsAppAccountId: 'profile-1',
        pluginId: CLIMBING_GUIDE_PLUGIN_ID,
        declarations: climbingGuideDatabases
      });
      try {
        const router = new CommandRouter({
          authorize: async () => ({
            allowed: true,
            scopeId: 'scope-1',
            targets: { scope: { id: 'scope-1' } }
          })
        } as never);
        registerClimbingGuideCommands({
          router,
          pluginId: CLIMBING_GUIDE_PLUGIN_ID,
          manifest: climbingGuideManifest,
          dataStore: {} as never,
          ephemeralStore: {} as never,
          mediaStore: mediaStore(JSON.stringify({
            source: { kind: 'local-json', name: 'Document topo' },
            crags: [{
              name: 'Document Crag',
              sectors: [{ name: 'Doc Sector', lines: [{ name: 'Doc Line', kind: 'route' }] }]
            }]
          })),
          databases: registry,
          configFor: async () => ({
            enabled: true,
            maxResults: 5,
            showCoordinates: true,
            attributionFooter: true,
            allowOnlineImports: false,
            maxImportBytes: 512 * 1024
          }),
          setConfig: async () => undefined,
          enqueuePluginJob: async () => undefined
        } as never);

        await expect(route(router, '/crag import-doc', { quotedMsgId: 'document-1' })).resolves.toMatchObject({
          response: { kind: 'text' }
        });
        expect(findCrag(registry.open('catalog'), 'Document Crag')?.name).toBe('Document Crag');
      } finally {
        registry.closeAll();
      }
    } finally {
      rmSync(rootDir, { recursive: true, force: true });
    }
  });
});

function mediaStore(rawJson: string): PluginMediaStore {
  const staged = new Map<string, Buffer>();
  return {
    async stageMessage(messageId) {
      staged.set('media-1', Buffer.from(rawJson, 'utf8'));
      return {
        ok: true,
        media: {
          id: 'media-1',
          pluginId: CLIMBING_GUIDE_PLUGIN_ID,
          messageId,
          filename: 'catalog.json',
          mimeType: 'application/json',
          extension: 'json',
          sizeBytes: Buffer.byteLength(rawJson),
          sha256: 'sha',
          createdAt: new Date('2026-06-27T00:00:00.000Z').toISOString()
        }
      };
    },
    async read(mediaId) {
      const buffer = staged.get(mediaId);
      return buffer
        ? {
            buffer,
            media: {
              id: mediaId,
              pluginId: CLIMBING_GUIDE_PLUGIN_ID,
              messageId: 'document-1',
              filename: 'catalog.json',
              mimeType: 'application/json',
              extension: 'json',
              sizeBytes: buffer.length,
              sha256: 'sha',
              createdAt: new Date('2026-06-27T00:00:00.000Z').toISOString()
            }
          }
        : undefined;
    },
    async delete(mediaId) {
      staged.delete(mediaId);
    }
  };
}

async function route(router: CommandRouter, body: string, input: { quotedMsgId?: string | undefined } = {}) {
  const command = parseCommand(body);
  if (!command) {
    throw new Error('expected command');
  }
  return router.route({
    message: message(body, input.quotedMsgId),
    command,
    transport: new MockTransportAdapter(),
    actor: { wid: 'admin@c.us', aliases: ['admin@c.us'], fromMe: false }
  });
}

function message(body: string, quotedMsgId?: string | undefined): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'group@g.us',
    authorWid: 'admin@c.us',
    senderWid: 'admin@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-27T00:00:00.000Z'),
    type: 'chat',
    body,
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'group',
    ...(quotedMsgId ? { quotedMsgId } : {})
  };
}
