import type { PrismaClient, Scope } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { PLUGIN_MANIFESTS } from '../../plugins/pluginRegistry';
import type { PluginManifest } from '../../plugins/pluginManifest';
import type { TranslateFn } from '../i18n';

type ScopeConfigEntry = {
  scopeId: string;
  config: Record<string, unknown>;
};

export class PluginManager {
  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly manifests: PluginManifest[] = PLUGIN_MANIFESTS
  ) {}

  async syncDefinitions(): Promise<void> {
    for (const manifest of this.manifests) {
      await this.db.pluginDefinition.upsert({
        where: { pluginId_version: { pluginId: manifest.pluginId, version: manifest.version } },
        create: {
          pluginId: manifest.pluginId,
          version: manifest.version,
          description: this.defaultDescription(manifest)
        },
        update: {
          description: this.defaultDescription(manifest)
        }
      });
    }
  }

  listManifests(): PluginManifest[] {
    return this.manifests;
  }

  describe(pluginId: string, t?: TranslateFn | undefined): string {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return t ? t('core.plugin.unknown', { pluginId }) : `Unknown plugin: ${pluginId}`;
    }
    return t ? t(manifest.descriptionKey) : this.defaultDescription(manifest);
  }

  async setEnabled(pluginId: string, scopeId: string, enabled: boolean): Promise<void> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    await this.db.pluginInstance.upsert({
      where: { pluginId_scopeId: { pluginId, scopeId } },
      create: {
        pluginId,
        scopeId,
        enabled,
        configJson: manifest.configSchema.parse({})
      },
      update: { enabled }
    });
  }

  async configure(pluginId: string, scopeId: string, config: unknown): Promise<void> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    const parsed = manifest.configSchema.parse(config);
    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_scopeId: { pluginId, scopeId } }
    });
    await this.db.pluginInstance.upsert({
      where: { pluginId_scopeId: { pluginId, scopeId } },
      create: {
        pluginId,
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

  async status(pluginId: string, scopeId: string): Promise<string> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return `Unknown plugin: ${pluginId}`;
    }
    const instance = await this.db.pluginInstance.findUnique({
      where: { pluginId_scopeId: { pluginId, scopeId } }
    });
    const effective = await this.resolveConfig(pluginId, scopeId);
    return [
      `${pluginId}@${manifest.version}`,
      `enabled=${instance?.enabled ?? false}`,
      `directConfig=${JSON.stringify(instance?.configJson ?? {})}`,
      `effectiveConfig=${JSON.stringify(effective.config)}`,
      `inheritance=${effective.sources.map((source) => source.scopeId).join(' -> ') || 'none'}`
    ].join('\n');
  }

  async resolveConfig(pluginId: string, scopeId: string): Promise<{ config: Record<string, unknown>; sources: ScopeConfigEntry[] }> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      throw new Error(`Unknown plugin: ${pluginId}`);
    }
    const scopeIds = await this.scopeLineage(scopeId);
    const instances = await this.db.pluginInstance.findMany({
      where: {
        pluginId,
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

  explain(pluginId: string): string {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return `Unknown plugin: ${pluginId}`;
    }
    return [
      `${manifest.pluginId}@${manifest.version}`,
      `kind: ${manifest.kind}`,
      this.defaultDescription(manifest),
      `commands: ${manifest.commands.join(', ')}`,
      `permissions: ${manifest.requiredPermissions.join(', ') || 'none'}`,
      `capabilities: ${manifest.requiredBotCapabilities.join(', ') || 'none'}`,
      `dangerous: ${manifest.dangerousActions.join(', ') || 'none'}`,
      `jobs: ${manifest.backgroundJobs.join(', ') || 'none'}`
    ].join('\n');
  }

  private getManifest(pluginId: string): PluginManifest | undefined {
    return this.manifests.find((manifest) => manifest.pluginId === pluginId);
  }

  private defaultDescription(manifest: PluginManifest): string {
    return manifest.defaultMessages[manifest.descriptionKey] ?? manifest.descriptionKey;
  }
}

function asConfigRecord(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return {};
  }
  return value as Record<string, unknown>;
}
