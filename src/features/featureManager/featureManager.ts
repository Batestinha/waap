import type { PrismaClient, Scope } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { FEATURE_MANIFESTS, getFeatureManifest } from '../featureRegistry';

type ScopeConfigEntry = {
  scopeId: string;
  config: Record<string, unknown>;
};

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
    const effective = await this.resolveConfig(featureId, scopeId);
    return [
      `${featureId}@${manifest.version}`,
      `enabled=${instance?.enabled ?? false}`,
      `directConfig=${JSON.stringify(instance?.configJson ?? {})}`,
      `effectiveConfig=${JSON.stringify(effective.config)}`,
      `inheritance=${effective.sources.map((source) => source.scopeId).join(' -> ') || 'none'}`
    ].join('\n');
  }

  async resolveConfig(featureId: string, scopeId: string): Promise<{ config: Record<string, unknown>; sources: ScopeConfigEntry[] }> {
    const manifest = getFeatureManifest(featureId);
    if (!manifest) {
      throw new Error(`Unknown feature: ${featureId}`);
    }
    const scopeIds = await this.scopeLineage(scopeId);
    const instances = await this.db.featureInstance.findMany({
      where: {
        featureId,
        scopeId: { in: scopeIds }
      }
    });
    const byScope = new Map(instances.map((instance) => [instance.scopeId, asConfigRecord(instance.configJson)]));
    const sources: ScopeConfigEntry[] = [];
    const merged: Record<string, unknown> = {};

    for (const inheritedScopeId of scopeIds) {
      const config = byScope.get(inheritedScopeId);
      if (!config) {
        continue;
      }
      Object.assign(merged, config);
      sources.push({ scopeId: inheritedScopeId, config });
    }

    return {
      config: manifest.configSchema.parse(merged),
      sources
    };
  }

  private async scopeLineage(scopeId: string): Promise<string[]> {
    const lineage: string[] = [];
    const visited = new Set<string>();
    let currentScopeId: string | null = scopeId;

    while (currentScopeId) {
      if (visited.has(currentScopeId)) {
        throw new Error(`Scope tree cycle detected at ${currentScopeId}`);
      }
      visited.add(currentScopeId);
      const scope: Pick<Scope, 'id' | 'parentScopeId'> | null = await this.db.scope.findUnique({
        where: { id: currentScopeId },
        select: { id: true, parentScopeId: true }
      });
      if (!scope) {
        throw new Error(`Unknown scope: ${currentScopeId}`);
      }
      lineage.unshift(scope.id);
      currentScopeId = scope.parentScopeId;
    }

    return lineage;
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

function asConfigRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}
