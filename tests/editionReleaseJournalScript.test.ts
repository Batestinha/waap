import { execFileSync, spawnSync } from 'node:child_process';
import { mkdtempSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';

// Not in the image (no git or python3 there); the release operator runs the generator. The host's test containers
// use the image, so there the suite is skipped rather than failing on a missing tool.
const toolsPresent = ['git', 'python3'].every((tool) => !spawnSync(tool, ['--version'], { stdio: 'ignore' }).error);

describe.skipIf(!toolsPresent)('edition release journal generator', () => {
  it('keeps commit descriptions without trailers and says the whole history is listed', () => {
    const repo = mkdtempSync(join(tmpdir(), 'edition-git-'));
    const git = (...args: string[]) => execFileSync('git', ['-C', repo, '-c', 'user.name=t', '-c', 'user.email=t@example.invalid', ...args], { encoding: 'utf8' });
    git('init', '-q');
    git('commit', '-q', '--allow-empty', '-m', 'First');
    git('commit', '-q', '--allow-empty', '-m', 'Members can search editions (#3)\n\nThe search finds any word.\n\nBuilt by https://ci.example/1\nCo-Authored-By: A <a@example.invalid>');
    const out = join(repo, 'journal.json');
    execFileSync('python3', [join(process.cwd(), 'scripts/edition-release-journal.py'), '--checkout', repo, '--component', 'official.x',
      '--version', '1.0.0', '--repository', 'o/x', '--output', out]);
    const journal = JSON.parse(readFileSync(out, 'utf8')) as { coversSince: string | null; entries: Array<{ notes: string }> };
    expect(journal.coversSince).toBeNull();
    expect(journal.entries[0]?.notes).toBe('Members can search editions (#3)\nThe search finds any word.');
  });
});
