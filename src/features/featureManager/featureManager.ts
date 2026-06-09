import type { PrismaClient } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { FEATURE_MANIFESTS, getFeatureManifest } from '../featureRegistry';

export class FeatureManager {
  constructor(private readonly db: PrismaClient = prisma) {}

  async syncDefinitions(): Promise<void> {
    for (const manifest of FEATURE_MANIFESTS) {
      await this.db.featureDefinition.upsert({
        where: { featureId_version: { featureId: manifest.featureId, version: manifest.version } },
        create: {
          featureId: manifest.featureId,
          version: manifest.version,
          description: manifest.description
        },
        update: {
          description: manifest.description
        }
      });
    }
  }

  listManifests(): typeof FEATURE_MANIFESTS {
    return FEATURE_MANIFESTS;
  }

  async setEnabled(featureId: string, scopeId: string, enabled: boolean): Promise<void> {
    const manifest = getFeatureManifest(featureId);
    if (!manifest) {
      throw new Error(`Unknown feature: ${featureId}`);
    }
    await this.db.featureInstance.upsert({
      where: { featureId_scopeId: { featureId, scopeId } },
      create: {
        featureId,
        scopeId,
        enabled,
        configJson: manifest.configSchema.parse({})
      },
      update: { enabled }
    });
  }

  async configure(featureId: string, scopeId: string, config: unknown): Promise<void> {
    const manifest = getFeatureManifest(featureId);
    if (!manifest) {
      throw new Error(`Unknown feature: ${featureId}`);
    }
    const parsed = manifest.configSchema.parse(config);
    const current = await this.db.featureInstance.findUnique({
      where: { featureId_scopeId: { featureId, scopeId } }
    });
    await this.db.featureInstance.upsert({
      where: { featureId_scopeId: { featureId, scopeId } },
      create: {
        featureId,
        scopeId,
        enabled: false,
        configJson: parsed
      },
      update: {
        configJson: {
          ...((current?.configJson as Record<string, unknown> | null) ?? {}),
          ...parsed
        }
      }
    });
  }

  async status(featureId: string, scopeId: string): Promise<string> {
    const manifest = getFeatureManifest(featureId);
    if (!manifest) {
      return `Unknown feature: ${featureId}`;
    }
    const instance = await this.db.featureInstance.findUnique({
      where: { featureId_scopeId: { featureId, scopeId } }
    });
    return [
      `${featureId}@${manifest.version}`,
      `enabled=${instance?.enabled ?? false}`,
      `config=${JSON.stringify(instance?.configJson ?? {})}`,
      'inheritance=direct-scope-only (TODO: full scope-tree inheritance)'
    ].join('\n');
  }

  explain(featureId: string): string {
    const manifest = getFeatureManifest(featureId);
    if (!manifest) {
      return `Unknown feature: ${featureId}`;
    }
    return [
      `${manifest.featureId}@${manifest.version}`,
      manifest.description,
      `commands: ${manifest.commands.join(', ')}`,
      `permissions: ${manifest.requiredPermissions.join(', ') || 'none'}`,
      `capabilities: ${manifest.requiredBotCapabilities.join(', ') || 'none'}`,
      `dangerous: ${manifest.dangerousActions.join(', ') || 'none'}`,
      `jobs: ${manifest.backgroundJobs.join(', ') || 'none'}`
    ].join('\n');
  }
}
