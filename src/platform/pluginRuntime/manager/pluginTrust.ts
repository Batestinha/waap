import { createHash, createPublicKey, verify as verifySignature } from 'node:crypto';
import type { PluginTrustLevel } from '@prisma/client';

export interface TrustedPublicKey {
  keyId: string;
  publicKeyPem?: string | undefined;
  publicKeyBase64?: string | undefined;
  official?: boolean | undefined;
}

export interface PluginLoadPolicy {
  allowLocalDev: boolean;
  allowUnverifiedLoad: boolean;
  trustedPublicKeys: TrustedPublicKey[];
}

export function parseTrustedPublicKeys(raw: string | undefined): TrustedPublicKey[] {
  if (!raw?.trim()) {
    return [];
  }
  const parsed = JSON.parse(raw) as unknown;
  if (!Array.isArray(parsed)) {
    throw new Error('PLUGIN_TRUSTED_PUBLIC_KEYS_JSON must be an array.');
  }
  return parsed.map((entry) => {
    if (!entry || typeof entry !== 'object') {
      throw new Error('Trusted public key entries must be objects.');
    }
    const record = entry as Record<string, unknown>;
    if (typeof record.keyId !== 'string' || !record.keyId) {
      throw new Error('Trusted public key entries require keyId.');
    }
    return {
      keyId: record.keyId,
      ...(typeof record.publicKeyPem === 'string' ? { publicKeyPem: record.publicKeyPem } : {}),
      ...(typeof record.publicKeyBase64 === 'string' ? { publicKeyBase64: record.publicKeyBase64 } : {}),
      ...(typeof record.official === 'boolean' ? { official: record.official } : {})
    };
  });
}

export function isTrustLevelLoadable(trustLevel: PluginTrustLevel, policy: PluginLoadPolicy): boolean {
  switch (trustLevel) {
    case 'OFFICIAL':
    case 'VERIFIED':
      return true;
    case 'LOCAL_DEV':
      return policy.allowLocalDev;
    case 'UNSAFE':
      return policy.allowUnverifiedLoad;
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}

export function verifyEd25519ChecksumSignature(input: {
  checksumSha256: string;
  signatureBase64: string;
  keyId: string;
  trustedKeys: TrustedPublicKey[];
}): { verified: boolean; official: boolean } {
  const key = input.trustedKeys.find((candidate) => candidate.keyId === input.keyId);
  if (!key) {
    return { verified: false, official: false };
  }
  const publicKey = key.publicKeyPem
    ? createPublicKey(key.publicKeyPem)
    : key.publicKeyBase64
      ? createPublicKey({
          key: Buffer.from(key.publicKeyBase64, 'base64'),
          format: 'der',
          type: 'spki'
        })
      : undefined;
  if (!publicKey) {
    return { verified: false, official: false };
  }
  const verified = verifySignature(
    null,
    Buffer.from(input.checksumSha256, 'utf8'),
    publicKey,
    Buffer.from(input.signatureBase64, 'base64')
  );
  return { verified, official: verified && key.official === true };
}
