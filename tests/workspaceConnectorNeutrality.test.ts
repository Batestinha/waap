import { readFile, readdir } from 'node:fs/promises';
import { workspaceConnectorCanonicalJson } from '../packages/workspace-connector-contracts/src';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const forbiddenBusinessTerms = [
  /topomare/iu,
  /piwigo/iu,
  /gallery/iu,
  /rockdev/iu,
  /rockdb/iu,
  /rockingest/iu,
  /climbing-ingest/iu
];

/**
 * Names the plugin shares with the archive site over the wire stay as they are (user 12-09): endpoint paths such as
 * '/v1/workspace-connector/v2/gallery-cutover-settings' and capability ids such as 'gallery.media.upload.v1'. Only
 * those string literals are left out; wording people see and every other identifier stays checked.
 */
const wireIdentifier = /(['"`])(?:\/v\d+\/[a-z0-9/-]+|[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+\.v\d+)\1/gu;

describe('official.integration-manager neutrality (formerly official.workspace-connector)', () => {
  it('contains no Workspace-vendor or application business imports/literals', async () => {
    const roots = [
      // Integration Manager source (source-only pin, IM main 0e275e6): sign-in texts name no deployment since 1.7.2,
      // and the cut-over settings method since IM #26.
      path.resolve('.cache/official-plugin-tests/integration-manager/src'),
      path.resolve('packages/workspace-connector-contracts/src')
    ];
    const files = (await Promise.all(roots.map(sourceFiles))).flat();
    const violations: string[] = [];
    for (const file of files) {
      const source = (await readFile(file, 'utf8')).replace(wireIdentifier, "''");
      for (const term of forbiddenBusinessTerms) {
        if (term.test(source)) violations.push(`${path.relative(process.cwd(), file)}: ${term.source}`);
      }
    }
    expect(violations).toEqual([]);
  });
});

async function sourceFiles(directory: string): Promise<string[]> {
  const entries = await readdir(directory, { withFileTypes: true });
  return (await Promise.all(entries.map(async (entry) => {
    const candidate = path.join(directory, entry.name);
    return entry.isDirectory()
      ? sourceFiles(candidate)
      : /\.(?:ts|json)$/u.test(entry.name) ? [candidate] : [];
  }))).flat();
}

it('canonicalizes wire keys in code-unit order independently of the host locale', () => {
  expect(workspaceConnectorCanonicalJson({ 'ä': 2, z: 1, nested: { b: 2, a: 1 } }))
    .toBe('{"nested":{"a":1,"b":2},"z":1,"ä":2}');
});
