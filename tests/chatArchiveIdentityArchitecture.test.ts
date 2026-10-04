import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

describe('chat archive identity architecture', () => {
  it('delegates WID-to-identity mapping exclusively to IdentityAddressService', async () => {
    const service = await source('src/platform/chatArchive/chatArchiveService.ts');
    const access = await source('src/platform/chatArchive/chatArchiveAccessService.ts');

    expect(service).toContain('resolvePersistedStableIdentities(addresses)');
    expect(access).toContain('resolveStableIdentity(actorWid)');
    expect(service).not.toMatch(/\bdb\.waIdentity(?:Alias)?\b/);
    expect(service).not.toMatch(/aliases:\s*\{\s*some:/);
    expect(service).not.toContain('identityAddresses.resolve(');
    expect(access).not.toContain('identityAddresses.findByWid(');
  });

  it('uses stable identity ids for state and avatar correlation', async () => {
    const state = await source('src/platform/chatArchive/chatArchiveObjectState.ts');
    const transcript = await source('src/platform/chatArchive/chatArchiveTranscript.ts');
    const service = await source('src/platform/chatArchive/chatArchiveService.ts');
    const identityConsumers = `${state}\n${transcript}`;

    expect(identityConsumers).not.toMatch(/actorIdentity\?\.(?:wids|lids|aliases)/);
    expect(transcript).not.toMatch(/identity\?\.aliases/);
    expect(transcript).toContain('avatarDataUrls.get(identity.identityId)');
    expect(service).not.toMatch(/authorIdentity\?\.aliases/);
    expect(service).toContain('refsByIdentityId.set(identity.identityId');
  });
});

async function source(path: string): Promise<string> {
  return readFile(pathModule(path), 'utf8');
}

function pathModule(relativePath: string): string {
  return path.join(process.cwd(), relativePath);
}
