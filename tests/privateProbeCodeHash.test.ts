import { createHash } from 'node:crypto';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';
import { PRIVATE_PROBE_CODE_HASH } from '../src/platform/transport/privateProbes/codeHash';

it('names the private-probe code it ships with', () => {
  const source = readFileSync(path.join(__dirname, '../src/platform/transport/privateProbes/index.ts'));
  expect(PRIVATE_PROBE_CODE_HASH, 'run: sha256sum src/platform/transport/privateProbes/index.ts').toBe(createHash('sha256').update(source).digest('hex'));
});
