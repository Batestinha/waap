import { Prisma, type PrismaClient, type Scope } from '@prisma/client';
import { prisma } from '../../db/prisma';
import { PLUGIN_MANIFESTS } from '../../plugins/pluginRegistry';
import type { PluginManifest } from '../../plugins/pluginManifest';
import type { TranslateFn } from '../i18n';
import type { AuditLogger } from '../../audit/auditLog';
import { PrismaAuditLogger } from '../../audit/auditLog';
import { IdentityRepository } from '../ownerManager/identityRepository';

type ScopeConfigEntry = {
  scopeId: string;
  config: Record<string, unknown>;
};

export type PluginConfigMutationResult =
  | { kind: 'unknown-plugin'; pluginId: string }
  | { kind: 'unknown-key'; pluginId: string; key: string; knownKeys: string[] }
  | { kind: 'invalid-config'; pluginId: string; reason: string }
  | {
      kind: 'noop';
      reason: 'key-not-set' | 'already-default';
      pluginId: string;
      scopeId: string;
      key?: string | undefined;
      removedKeys: number;
    }
  | {
      kind: 'updated';
      pluginId: string;
      scopeId: string;
      removedKeys: number;
      removedKey?: string | undefined;
    };

export class PluginManager {
  private readonly identities: IdentityRepository;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly manifests: PluginManifest[] = PLUGIN_MANIFESTS,
    private readonly audit: AuditLogger = new PrismaAuditLogger(db)
  ) {
    this.identities = new IdentityRepository(db);
  }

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

  async unsetConfig(pluginId: string, scopeId: string, key: string, actorWid: string): Promise<PluginConfigMutationResult> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }
    const knownKeys = manifestConfigKeys(manifest);
    if (knownKeys.length > 0 && !knownKeys.includes(key)) {
      return { kind: 'unknown-key', pluginId, key, knownKeys };
    }

    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_scopeId: { pluginId, scopeId } }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    if (!Object.hasOwn(currentConfig, key)) {
      return { kind: 'noop', reason: 'key-not-set', pluginId, scopeId, key, removedKeys: 0 };
    }

    const nextConfig = { ...currentConfig };
    delete nextConfig[key];
    const validation = await this.validateEffectiveConfig(manifest, pluginId, scopeId, nextConfig);
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    await this.db.pluginInstance.upsert({
      where: { pluginId_scopeId: { pluginId, scopeId } },
      create: {
        pluginId,
        scopeId,
        enabled: false,
        configJson: nextConfig as Prisma.InputJsonObject
      },
      update: { configJson: nextConfig as Prisma.InputJsonObject }
    });
    await this.auditPluginConfigMutation({
      actorWid,
      scopeId,
      action: 'plugin.config.unset',
      pluginId,
      targetJson: {
        pluginId,
        scopeId,
        removedKey: key,
        removedKeys: 1,
        sensitiveKey: isSensitiveConfigKey(key)
      }
    });
    return { kind: 'updated', pluginId, scopeId, removedKeys: 1, removedKey: key };
  }

  async resetConfig(pluginId: string, scopeId: string, actorWid: string): Promise<PluginConfigMutationResult> {
    const manifest = this.getManifest(pluginId);
    if (!manifest) {
      return { kind: 'unknown-plugin', pluginId };
    }

    const defaults = safeParseConfig(manifest, {});
    if (!defaults.ok) {
      return { kind: 'invalid-config', pluginId, reason: defaults.reason };
    }

    const current = await this.db.pluginInstance.findUnique({
      where: { pluginId_scopeId: { pluginId, scopeId } }
    });
    const currentConfig = asConfigRecord(current?.configJson);
    const removedKeys = Object.keys(currentConfig).length;
    if (removedKeys === 0) {
      return { kind: 'noop', reason: 'already-default', pluginId, scopeId, removedKeys: 0 };
    }

    const validation = await this.validateEffectiveConfig(manifest, pluginId, scopeId, {});
    if (!validation.ok) {
      return { kind: 'invalid-config', pluginId, reason: validation.reason };
    }

    await this.db.pluginInstance.upsert({
      where: { pluginId_scopeId: { pluginId, scopeId } },
      create: {
        pluginId,
        scopeId,
        enabled: false,
        configJson: {}
      },
      update: { configJson: {} }
    });
    await this.auditPluginConfigMutation({
      actorWid,
      scopeId,
      action: 'plugin.config.reset',
      pluginId,
      targetJson: {
        pluginId,
        scopeId,
        removedKeys,
        sensitiveKeysRemoved: Object.keys(currentConfig).filter(isSensitiveConfigKey)
      }
    });
    return { kind: 'updated', pluginId, scopeId, removedKeys };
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
      `directConfig=${JSON.stringify(redactSensitiveConfig(asConfigRecord(instance?.configJson)))}`,
      `effectiveConfig=${JSON.stringify(redactSensitiveConfig(effective.config))}`,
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
    const physicalLineage = await this.physicalScopeLineage(scopeId);
    const communityScopeId = await this.resolveCommunityInheritanceScope(scopeId);
    if (!communityScopeId || physicalLineage.includes(communityScopeId)) {
      return physicalLineage;
    }
    return unique([
      ...(await this.physicalScopeLineage(communityScopeId)),
      ...physicalLineage
    ]);
  }

  private async physicalScopeLineage(scopeId: string): Promise<string[]> {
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

  private async resolveCommunityInheritanceScope(scopeId: string): Promise<string | undefined> {
    const scopeGroups = this.db.scopeGroup as PrismaClient['scopeGroup'] | undefined;
    const groupRegistry = this.db.groupRegistry as PrismaClient['groupRegistry'] | undefined;
    if (!scopeGroups || !groupRegistry) {
      return undefined;
    }

    const links = await scopeGroups.findMany({
      where: { scopeId },
      take: 2,
      orderBy: { id: 'asc' },
      include: {
        group: {
          include: {
            communityMetadata: true
          }
        }
      }
    });
    if (links.length !== 1) {
      return undefined;
    }
    const linkedParentChatId = links[0]?.group.communityMetadata?.linkedParentChatId;
    if (!linkedParentChatId) {
      return undefined;
    }
    const communityGroup = await groupRegistry.findUnique({
      where: { chatId: linkedParentChatId },
      include: {
        communityPolicy: true
      }
    });
    if (!communityGroup?.communityPolicy?.enabled || !communityGroup.communityPolicy.communityScopeId) {
      return undefined;
    }
    return communityGroup.communityPolicy.communityScopeId;
  }

  private async validateEffectiveConfig(
    manifest: PluginManifest,
    pluginId: string,
    scopeId: string,
    directConfig: Record<string, unknown>
  ): Promise<{ ok: true } | { ok: false; reason: string }> {
    try {
      const scopeIds = await this.scopeLineage(scopeId);
      const instances = await this.db.pluginInstance.findMany({
        where: {
          pluginId,
          scopeId: { in: scopeIds }
        }
      });
      const byScope = new Map(instances.map((instance) => [instance.scopeId, asConfigRecord(instance.configJson)]));
      byScope.set(scopeId, directConfig);
      const merged: Record<string, unknown> = {};
      for (const inheritedScopeId of scopeIds) {
        Object.assign(merged, byScope.get(inheritedScopeId) ?? {});
      }
      manifest.configSchema.parse(merged);
      return { ok: true };
    } catch (error) {
      return { ok: false, reason: error instanceof Error ? error.message : String(error) };
    }
  }

  private async auditPluginConfigMutation(input: {
    actorWid: string;
    scopeId: string;
    action: string;
    pluginId: string;
    targetJson: Record<string, unknown>;
  }): Promise<void> {
    const actor = await this.identities.ensureIdentity(input.actorWid);
    await this.audit.record({
      actorIdentityId: actor.id,
      scopeId: input.scopeId,
      action: input.action,
      targetJson: input.targetJson
    });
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

function safeParseConfig(manifest: PluginManifest, config: unknown): { ok: true } | { ok: false; reason: string } {
  try {
    manifest.configSchema.parse(config);
    return { ok: true };
  } catch (error) {
    return { ok: false, reason: error instanceof Error ? error.message : String(error) };
  }
}

function manifestConfigKeys(manifest: PluginManifest): string[] {
  if ('keyof' in manifest.configSchema && typeof manifest.configSchema.keyof === 'function') {
    const keyEnum = manifest.configSchema.keyof();
    if (Array.isArray(keyEnum.options)) {
      return keyEnum.options.filter((key: unknown): key is string => typeof key === 'string').sort();
    }
  }
  return [];
}

export function isSensitiveConfigKey(key: string): boolean {
  return /(token|secret|password|api[-_]?key|auth|credential|private[-_]?key|access[-_]?key)/i.test(key);
}

function redactSensitiveConfig(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(
    Object.entries(config).map(([key, value]) => [
      key,
      isSensitiveConfigKey(key) ? '[redacted]' : value
    ])
  );
}

function unique<T>(values: T[]): T[] {
  return [...new Set(values)];
}
