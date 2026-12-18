import { z } from 'zod';
import { Prisma, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../config/runtimeConfig';
import { accountContract, accessOwner, parseAccess } from '../integrations/accountDelivery';
import { pluginPackageManifestSchema } from '../pluginRuntime/manager/pluginPackageManifest';
import { installedPluginPanelDescriptors } from './controlCatalog/installedPluginPanels';
import { loadConsolePluginSource } from './consolePluginSource';
import type { AccountAccessConsole } from '../../../packages/plugin-sdk/src/account-delivery';

const id = z.string().min(1).max(200);
const revision = z.number().int().positive();
const accessChange = z.union([
  z.object({ botId: id, revision, mode: z.enum(['inherit', 'enabled', 'disabled']) }).strict(),
  z.object({ botId: id, revision, grant: id }).strict(),
  z.object({ botId: id, revision, revoke: id }).strict()
]);
const error = (statusCode: number, message: string) => Object.assign(new Error(message), { statusCode });
const trusted = ['OFFICIAL', 'VERIFIED'] as const;

export class PluginInstallationExtensions {
  constructor(private readonly db: PrismaClient, private readonly config: AppConfig) {}

  private async extension(pluginId: string, extensionId: string) {
    const source = await loadConsolePluginSource(this.db, this.config, pluginId);
    if (!source?.verifiedDigest) throw error(404, 'Verified plugin installation unavailable.');
    const installation = await this.db.pluginInstallation.findFirst({
      where: { pluginId, status: 'INSTALLED', removedAt: null, trustLevel: { in: [...trusted] },
        checksumSha256: source.verifiedDigest, installedPath: source.packageDir }
    });
    if (!installation) throw error(404, 'Verified plugin installation unavailable.');
    const manifest = pluginPackageManifestSchema.parse(installation.packageManifestJson);
    const extension = manifest.operatorConsole.extensions?.find(item =>
      item.id === extensionId && item.targets.length === 1 && item.targets[0] === 'installation');
    if (!extension) throw error(404, 'Installation extension unavailable.');
    const operations = new Set(manifest.consoleOperations.filter(op =>
      op.authorization === 'installation-operator').map(op => op.operationId));
    const panels = manifest.operatorConsole.panels.filter(panel => extension.panelIds.includes(panel.id)
      && operations.has(`${pluginId}.${panel.stateOperation}`));
    return { source, manifest, operations, panels,
      installation: { id: installation.id, checksumSha256: source.verifiedDigest, installedPath: source.packageDir } };
  }

  async controls(pluginId: string, extensionId: string) {
    const { manifest, panels } = await this.extension(pluginId, extensionId);
    return installedPluginPanelDescriptors({ ...manifest, operatorConsole: { ...manifest.operatorConsole, panels } })
      .map(descriptor => ({ descriptor, effectiveValue: null, source: 'internal' as const,
        restartRequirement: descriptor.restartRequirement, redacted: false, validationWarnings: [] }));
  }

  async invoke(pluginId: string, extensionId: string, operation: string, input: unknown, actor: string, readOnly: boolean) {
    const { source, manifest, operations, panels, installation } = await this.extension(pluginId, extensionId);
    const operationId = `${pluginId}.${operation}`;
    const declaration = manifest.consoleOperations.find(op => op.operationId === operationId);
    const endpoint = `/api/v1/plugins/${pluginId}/:scopeId/operations/${operation}`;
    if (!declaration || !operations.has(operationId) ||
      !panels.some(panel => Object.values(panel.builderEndpoints).some(url => url.replace('/:unitId/', '/:scopeId/').split('?')[0] === endpoint))) {
      throw error(404, 'Operation unavailable in this extension.');
    }
    if (readOnly && declaration.access !== 'read') throw error(405, 'Use POST for this operation.');
    const providesAccountAccess = source.plugin.manifest.hostContracts?.some(contract => contract.contract === accountContract);
    if (providesAccountAccess) await this.assertAccountProvider(this.db, pluginId);
    const handlers = source.plugin.registerInstallationConsoleOperations?.({
      pluginId,
      ...(providesAccountAccess ? { accountAccess: this.accountAccess(pluginId, installation, actor, declaration.access === 'mutation') } : {})
    }) ?? [];
    const matching = handlers.filter(handler => handler.operationId === operationId);
    if (matching.length !== 1) throw error(404, 'Operation handler unavailable.');
    return matching[0]!.handler(input);
  }

  private async assertAccountProvider(db: Pick<PrismaClient, 'pluginInstallation'>, pluginId: string) {
    const installed = await db.pluginInstallation.findMany({
      where: { status: 'INSTALLED', removedAt: null, trustLevel: { in: [...trusted] } },
      select: { packageManifestJson: true }
    });
    const providers = installed.flatMap(row => {
      const result = pluginPackageManifestSchema.safeParse(row.packageManifestJson);
      return result.success && result.data.hostContracts?.some(contract => contract.contract === accountContract)
        ? [result.data.pluginId] : [];
    });
    if (providers.length !== 1 || providers[0] !== pluginId) throw error(409, 'Choose a single account-delivery provider.');
  }

  private accountAccess(pluginId: string, installation: { id: string; checksumSha256: string; installedPath: string },
    actor: string, writable: boolean): AccountAccessConsole {
    const unitKey = async (tx: Pick<PrismaClient, 'unit'>, botId: string) => {
      const units = await tx.unit.findMany({ where: { ownerBotId: botId, kind: 'ACCOUNT' }, select: { id: true }, take: 2 });
      if (units.length !== 1) throw error(409, 'This bot needs one account management unit.');
      return { botId, unitId: units[0]!.id, pluginId: accessOwner, key: pluginId };
    };
    return {
      findBots: async (raw, after) => {
        const query = z.string().trim().max(160).parse(raw);
        const bots = await this.db.bot.findMany({
          where: { ...(query ? { name: { contains: query, mode: 'insensitive' } } : {}),
            ...(after ? { id: { gt: id.parse(after) } } : {}) },
          select: { id: true, name: true }, orderBy: { id: 'asc' }, take: 31
        });
        return { options: bots.slice(0, 30).map(bot => ({ value: bot.id, label: bot.name })),
          ...(bots.length > 30 ? { next: bots[29]!.id } : {}) };
      },
      read: async botId => this.db.$transaction(async tx => {
        const bot = await tx.bot.findUnique({ where: { id: id.parse(botId) }, select: { id: true, name: true, revision: true } });
        if (!bot) throw error(404, 'Bot unavailable.');
        const key = await unitKey(tx, bot.id);
        const row = await tx.botPluginRecord.findUnique({ where: { botId_unitId_pluginId_key: key } });
        const access = parseAccess(row?.value);
        const people = await tx.waIdentity.findMany({ where: { id: { in: access.grants } }, select: { id: true, displayName: true } });
        const labels = new Map(people.map(person => [person.id, person.displayName]));
        return { ...bot, mode: access.mode, grants: access.grants.map(id => ({ id, label: labels.get(id) || id })) };
      }, { isolationLevel: 'RepeatableRead' }),
      findPeople: async raw => {
        const query = z.string().trim().max(160).parse(raw);
        if (query.length < 2) return [];
        const people = await this.db.waIdentity.findMany({
          where: { OR: [{ id: query }, { displayName: { contains: query, mode: 'insensitive' } }] },
          select: { id: true, displayName: true }, orderBy: [{ displayName: 'asc' }, { id: 'asc' }], take: 30
        });
        return people.map(person => ({ value: person.id, label: person.displayName || person.id }));
      },
      change: async raw => {
        if (!writable) throw error(403, 'This operation is read-only.');
        const change = accessChange.parse(raw);
        await this.db.$transaction(async tx => {
          const selected = await tx.pluginInstallation.findFirst({ where: { ...installation, pluginId,
            status: 'INSTALLED', removedAt: null, trustLevel: { in: [...trusted] } }, select: { id: true } });
          if (!selected) throw error(409, 'The account-delivery installation changed.');
          await this.assertAccountProvider(tx, pluginId);
          const bot = await tx.bot.findUnique({ where: { id: change.botId }, select: { revision: true } });
          if (bot?.revision !== change.revision) throw error(409, 'Refresh the bot before editing access.');
          const key = await unitKey(tx, change.botId);
          const where = { botId_unitId_pluginId_key: key };
          const before = parseAccess((await tx.botPluginRecord.findUnique({ where }))?.value);
          const grants = new Set(before.grants);
          if ('grant' in change) {
            if (before.mode !== 'enabled') throw error(409, 'Enable independent access before granting it.');
            if (!await tx.waIdentity.findUnique({ where: { id: change.grant }, select: { id: true } })) {
              throw error(404, 'Identity unavailable.');
            }
            grants.add(change.grant);
          }
          if ('revoke' in change) grants.delete(change.revoke);
          const value = { mode: 'mode' in change ? change.mode : before.mode, grants: [...grants] };
          if (before.mode === value.mode && before.grants.length === value.grants.length) return;
          const updated = await tx.bot.updateMany({ where: { id: change.botId, revision: change.revision },
            data: { revision: { increment: 1 } } });
          if (updated.count !== 1) throw error(409, 'Refresh the bot before editing access.');
          await tx.botPluginRecord.upsert({ where, create: { ...key, value }, update: { value } });
          await tx.auditLog.create({ data: { action: 'account_access.changed', targetJson: { botId: change.botId },
            metadataJson: { actor, pluginId, mode: value.mode, grantCount: grants.size } } });
        }, { isolationLevel: 'Serializable' }).catch(cause => {
          if (cause instanceof Prisma.PrismaClientKnownRequestError && cause.code === 'P2034') {
            throw error(409, 'Refresh the bot before editing access.');
          }
          throw cause;
        });
      }
    };
  }
}
