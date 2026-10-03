import { readFile, readdir } from 'node:fs/promises';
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

describe('official.workspace-connector neutrality', () => {
  it('contains no Workspace-vendor or application business imports/literals', async () => {
    const roots = [
      path.resolve('.cache/official-plugin-tests/workspace-connector/src'),
      path.resolve('packages/workspace-connector-contracts/src')
    ];
    const files = (await Promise.all(roots.map(sourceFiles))).flat();
    const violations: string[] = [];
    for (const file of files) {
      const source = await readFile(file, 'utf8');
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
