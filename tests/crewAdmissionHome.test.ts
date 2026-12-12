import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { expect, it } from 'vitest';
import { verifyAdmissionHome } from '../src/platform/governance/crews/crewPluginData';

it('requires a matching receipt, approved unit and staged databases on the serving host', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'crew-cutover-'));
  try {
    const data = JSON.stringify({ scopes: ['unit'], databases: ['test.plugin/test.sqlite'] });
    const sha = createHash('sha256').update(data).digest('hex');
    await writeFile(path.join(root, 'admission-receipt.json'), data);
    await expect(verifyAdmissionHome(root, sha, ['unit'])).rejects.toThrow();
    await mkdir(path.join(root, 'test.plugin'));
    await writeFile(path.join(root, 'test.plugin/test.sqlite'), 'fixture');
    await expect(verifyAdmissionHome(root, sha, ['unit'])).resolves.toBeUndefined();
    await expect(verifyAdmissionHome(root, sha, ['other'])).rejects.toThrow();
    await expect(verifyAdmissionHome(root, 'old', ['unit'])).rejects.toThrow();
  } finally { await rm(root, { recursive: true }); }
});
