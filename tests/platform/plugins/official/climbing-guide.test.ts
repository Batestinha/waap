import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { describe, expect, it } from 'vitest';
import { createPluginDatabaseRegistry, migratePluginDatabases } from '../../../../src/platform/pluginRuntime/runtime/pluginDatabase';
import { climbingGuideDatabases, CLIMBING_GUIDE_PLUGIN_ID } from '../../../../src/plugins/official/climbing-guide/manifest';
import { parseClimbingImportDocument } from '../../../../src/plugins/official/climbing-guide/importSchema';
import {
  catalogStats,
  findApproach,
  findCrag,
  findLine,
  importCatalog,
  searchCrags,
  searchLines
} from '../../../../src/plugins/official/climbing-guide/store';

describe('official.climbing-guide', () => {
  it('imports climbing-guide JSON into its plugin database and searches catalog entries', async () => {
    const rootDir = mkdtempSync(path.join(tmpdir(), 'climbing-guide-db-'));
    try {
      await migratePluginDatabases({
        rootDir,
        botProfileId: 'profile-1',
        pluginId: CLIMBING_GUIDE_PLUGIN_ID,
        declarations: climbingGuideDatabases,
        packageDir: path.join(process.cwd(), 'src/plugins/official/climbing-guide')
      });
      const registry = createPluginDatabaseRegistry({
        rootDir,
        botProfileId: 'profile-1',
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
});
