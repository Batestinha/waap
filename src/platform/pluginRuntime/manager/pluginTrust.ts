import { createHash } from 'node:crypto';
import type { PluginTrustLevel } from '@prisma/client';

export interface PluginLoadPolicy {
  allowLocalDev: boolean;
  allowUnverifiedLoad: boolean;
}

export function isTrustLevelLoadable(trustLevel: PluginTrustLevel, policy: PluginLoadPolicy): boolean {
  switch (trustLevel) {
    case 'OFFICIAL':
    case 'VERIFIED':
      return true;
    case 'LOCAL_DEV':
      return policy.allowLocalDev;
    case 'UNSAFE':
      return true;
  }
}

export function sha256Hex(data: Buffer | string): string {
  return createHash('sha256').update(data).digest('hex');
}
