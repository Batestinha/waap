import type { z } from 'zod';

export interface FeatureManifest {
  featureId: string;
  version: string;
  description: string;
  commands: string[];
  requiredPermissions: string[];
  requiredBotCapabilities: string[];
  configSchema: z.ZodTypeAny;
  dangerousActions: string[];
  backgroundJobs: string[];
}

export function validateFeatureManifest(manifest: FeatureManifest): FeatureManifest {
  if (!/^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/.test(manifest.featureId)) {
    throw new Error(`Invalid featureId: ${manifest.featureId}`);
  }
  if (manifest.commands.length === 0) {
    throw new Error(`Feature ${manifest.featureId} must declare at least one command.`);
  }
  return manifest;
}
