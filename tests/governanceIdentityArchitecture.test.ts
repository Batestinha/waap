import { readFileSync, readdirSync } from 'node:fs';
import { join, relative } from 'node:path';
import { describe, expect, it } from 'vitest';

const GOVERNANCE_ROOT = join(process.cwd(), 'src/platform/governance');
const GOVERNANCE_IDENTITY_DIRS = ['accounts', 'authz', 'groups', 'owners', 'permissions', 'subowners'];

describe('governance identity architecture', () => {
  it('keeps identity persistence and alias mapping behind IdentityAddressService', () => {
    const violations = governanceSources().flatMap(({ path, source }) => {
      const reasons = [
        source.includes('IdentityRepository') ? 'imports or instantiates IdentityRepository' : undefined,
        source.includes('identityRepository') ? 'references the identity repository module' : undefined,
        /\.aliases\s*\.\s*(?:map|some|includes|filter)\s*\(/.test(source)
          ? 'derives identity decisions from alias arrays'
          : undefined,
        /aliases:\s*\{\s*some:\s*\{\s*wid:/.test(source)
          ? 'queries identity aliases directly'
          : undefined
      ].filter((reason): reason is string => Boolean(reason));
      return reasons.map((reason) => `${relative(process.cwd(), path)}: ${reason}`);
    });

    expect(violations).toEqual([]);
  });
});

function governanceSources(): Array<{ path: string; source: string }> {
  return GOVERNANCE_IDENTITY_DIRS.flatMap((directory) => {
    const root = join(GOVERNANCE_ROOT, directory);
    return readdirSync(root, { withFileTypes: true })
      .filter((entry) => entry.isFile() && entry.name.endsWith('.ts'))
      .map((entry) => {
        const path = join(root, entry.name);
        return { path, source: readFileSync(path, 'utf8') };
      });
  });
}
