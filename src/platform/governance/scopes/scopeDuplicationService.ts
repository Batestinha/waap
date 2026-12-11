import { usableProfileWhere } from '../units/sharedProfiles';
import { copyProfileArchiveSettings } from '../../chatArchive/archivePolicyTransfer';
import { assignChatProfile, type ChatSelection } from '../crews/chatAssignments';
import {
  LocalePreferenceSubjectKind,
  Prisma,
  BotProfileKind,
  type PrismaClient
} from '@prisma/client';
import type { ChatArchivePolicy } from '../../chatArchive/chatArchiveService';
import { prisma } from '../../db/prisma';
import { ActionRateLimiter } from '../../security/actionRateLimiter';

export interface ScopeDuplicationOptions {
  copyPlugins: boolean;
  copyLanguage: boolean;
  copyArchivePolicy: boolean;
  copyGroups: boolean;
  copyAccess: boolean;
  copyIdentityPluginConfig: boolean;
}

export interface ScopeDuplicationInput extends ScopeDuplicationOptions {
  sourceScopeId: string;
  name: string;
  assignTo?: ChatSelection;
}

export interface ScopeDuplicationCounts {
  pluginInstances: number;
  pluginIdentityConfigs: number;
  languagePackInstallations: number;
  localePreferences: number;
  scopeGroups: number;
  roleAssignments: number;
  permissionOverrides: number;
  archiveScopePolicies: number;
  archiveScopeEnrollments: number;
}

export interface ScopeDuplicationResult {
  scope: {
    id: string;
    whatsAppAccountId: string;
    parentScopeId: string | null;
    kind: BotProfileKind;
    name: string;
  };
  sourceScopeId: string;
  options: ScopeDuplicationOptions;
  counts: ScopeDuplicationCounts;
}

export interface ScopeDuplicationContext {
  actorIdentityId: string;
  actorWid: string;
  archivePolicy: ChatArchivePolicy;
}

interface ScopeDuplicationServiceDeps {
  rateLimiter?: Pick<ActionRateLimiter, 'attempt'> | undefined;
  now?: (() => Date) | undefined;
}

export class ScopeDuplicationSourceNotFoundError extends Error {
  constructor(readonly sourceScopeId: string) {
    super(`Bot Profile not found: ${sourceScopeId}`);
    this.name = 'ScopeDuplicationSourceNotFoundError';
  }
}

export class ScopeDuplicationGlobalSourceError extends Error {
  constructor(readonly sourceScopeId: string) {
    super('Bot-wide settings cannot be duplicated.');
    this.name = 'ScopeDuplicationGlobalSourceError';
  }
}

export class ScopeDuplicationRateLimitError extends Error {
  constructor(readonly retryAfterMs: number) {
    super(`Duplicating Bot Profiles is rate-limited. Retry after ${retryAfterMs}ms.`);
    this.name = 'ScopeDuplicationRateLimitError';
  }
}

export class ScopeDuplicationService {
  private readonly rateLimiter: Pick<ActionRateLimiter, 'attempt'>;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string,
    runtimeBindingId: string,
    deps: ScopeDuplicationServiceDeps = {}
  ) {
    this.rateLimiter = deps.rateLimiter ?? new ActionRateLimiter(db, 60_000, runtimeBindingId);
  }

  async duplicate(input: ScopeDuplicationInput, context: ScopeDuplicationContext): Promise<ScopeDuplicationResult> {
    if (input.copyGroups || input.copyAccess) throw new Error('Manage chat assignments and access on the community or group.');
    const ownerFilter = usableProfileWhere(this.whatsAppAccountId);
    const source = await this.db.botProfile.findFirst({
      where: {
        id: input.sourceScopeId,
        ...ownerFilter
      },
      select: {
        id: true,
        kind: true
      }
    });
    if (!source) {
      throw new ScopeDuplicationSourceNotFoundError(input.sourceScopeId);
    }
    if (source.kind === BotProfileKind.GLOBAL) {
      throw new ScopeDuplicationGlobalSourceError(input.sourceScopeId);
    }

    const actorIdentityId = context.actorIdentityId.trim();
    if (!actorIdentityId) {
      throw new Error('Duplicating Bot Profiles requires a verified operator identity.');
    }
    const actor = await this.db.waIdentity.findUnique({
      where: { id: actorIdentityId },
      select: { id: true }
    });
    if (!actor) {
      throw new Error(`Operator identity ${actorIdentityId} is unavailable.`);
    }

    const rateLimit = await this.rateLimiter.attempt({
      actorIdentityId,
      action: 'scope.duplicate',
      scopeId: source.id
    });
    if (!rateLimit.allowed) {
      throw new ScopeDuplicationRateLimitError(rateLimit.retryAfterMs ?? 60_000);
    }

    return this.db.$transaction(async (tx) => {
      const transactionSource = await tx.botProfile.findFirst({
        where: {
          id: source.id,
          ...ownerFilter
        },
        select: {
          id: true,
          parentScopeId: true,
          whatsAppAccountId: true,
          timezone: true,
          kind: true
        }
      });
      if (!transactionSource) {
        throw new ScopeDuplicationSourceNotFoundError(source.id);
      }
      if (transactionSource.kind === BotProfileKind.GLOBAL) {
        throw new ScopeDuplicationGlobalSourceError(source.id);
      }

      const transactionActor = await tx.waIdentity.findUnique({
        where: { id: actorIdentityId },
        select: { id: true }
      });
      if (!transactionActor) {
        throw new Error(`Operator identity ${actorIdentityId} disappeared during the transaction.`);
      }
      const destination = await tx.botProfile.create({
        data: {
          whatsAppAccountId: this.whatsAppAccountId,
          parentScopeId: transactionSource.parentScopeId,
          timezone: input.copyLanguage ? transactionSource.timezone : null,
          kind: transactionSource.kind,
          name: input.name,
          createdByIdentityId: transactionActor.id
        },
        select: {
          id: true,
          whatsAppAccountId: true,
          parentScopeId: true,
          timezone: true,
          kind: true,
          name: true
        }
      });
      const counts = emptyCounts();

      if (input.copyPlugins) {
        const instances = await tx.pluginInstance.findMany({
          where: { botProfileId: transactionSource.id },
          select: {
            pluginId: true,
            enabled: true,
            configJson: true
          }
        });
        if (instances.length > 0) {
          const copied = await tx.pluginInstance.createMany({
            data: instances.map((instance) => ({
              pluginId: instance.pluginId,
              botProfileId: destination.id,
              enabled: instance.enabled,
              configJson: copyJson(instance.configJson)
            }))
          });
          counts.pluginInstances = copied.count;
        }
      }

      if (input.copyIdentityPluginConfig) {
        const identityConfigs = await tx.pluginIdentityConfig.findMany({
          where: {
            whatsAppAccountId: this.whatsAppAccountId,
            botProfileId: transactionSource.id
          },
          select: {
            pluginId: true,
            identityId: true,
            configJson: true
          }
        });
        if (identityConfigs.length > 0) {
          const copied = await tx.pluginIdentityConfig.createMany({
            data: identityConfigs.map((config) => ({
              whatsAppAccountId: this.whatsAppAccountId,
              pluginId: config.pluginId,
              identityId: config.identityId,
              botProfileId: destination.id,
              configJson: copyJson(config.configJson)
            }))
          });
          counts.pluginIdentityConfigs = copied.count;
        }
      }

      if (input.copyLanguage) {
        const installations = await tx.languagePackInstallation.findMany({
          where: {
            whatsAppAccountId: transactionSource.whatsAppAccountId,
            scopeKind: LocalePreferenceSubjectKind.SCOPE,
            scopeId: transactionSource.id
          },
          select: {
            packId: true,
            version: true,
            locale: true,
            displayName: true,
            source: true,
            enabled: true,
            manifestJson: true,
            catalogsJson: true,
            sourceCatalogsJson: true,
            sourceProvenanceJson: true,
            refreshConflictsJson: true
          }
        });
        if (installations.length > 0) {
          const copied = await tx.languagePackInstallation.createMany({
            data: installations.map((installation) => ({
              whatsAppAccountId: this.whatsAppAccountId,
              scopeKind: LocalePreferenceSubjectKind.SCOPE,
              scopeId: destination.id,
              packId: installation.packId,
              version: installation.version,
              locale: installation.locale,
              displayName: installation.displayName,
              source: installation.source,
              enabled: installation.enabled,
              manifestJson: copyJson(installation.manifestJson),
              catalogsJson: copyJson(installation.catalogsJson),
              sourceCatalogsJson: installation.sourceCatalogsJson == null ? Prisma.DbNull : copyJson(installation.sourceCatalogsJson),
              sourceProvenanceJson: installation.sourceProvenanceJson == null ? Prisma.DbNull : copyJson(installation.sourceProvenanceJson),
              refreshConflictsJson: installation.refreshConflictsJson == null ? Prisma.DbNull : copyJson(installation.refreshConflictsJson)
            }))
          });
          counts.languagePackInstallations = copied.count;
        }

        const localePreferences = await tx.localePreference.findMany({
          where: {
            whatsAppAccountId: transactionSource.whatsAppAccountId,
            subjectKind: LocalePreferenceSubjectKind.SCOPE,
            subjectId: transactionSource.id
          },
          select: {
            locale: true
          }
        });
        if (localePreferences.length > 0) {
          const copied = await tx.localePreference.createMany({
            data: localePreferences.map((preference) => ({
              whatsAppAccountId: this.whatsAppAccountId,
              subjectKind: LocalePreferenceSubjectKind.SCOPE,
              subjectId: destination.id,
              locale: preference.locale
            }))
          });
          counts.localePreferences = copied.count;
        }
      }

      if (input.copyArchivePolicy) {
        counts.archiveScopePolicies = Number(await copyProfileArchiveSettings(tx, transactionSource.whatsAppAccountId,
          transactionSource.id, this.whatsAppAccountId, destination.id));
      }

      if (input.assignTo) {
        await assignChatProfile(tx, input.assignTo, destination.id, context.actorWid);
      }
      const options = duplicationOptions(input);
      await tx.auditLog.create({
        data: {
          actorIdentityId: transactionActor.id,
          scopeId: destination.id,
          action: 'scope.duplicated',
          targetJson: {
            sourceScopeId: transactionSource.id,
            destinationScopeId: destination.id
          } as Prisma.InputJsonValue,
          metadataJson: {
            actorWid: context.actorWid,
            options,
            counts
          } as unknown as Prisma.InputJsonValue
        }
      });

      return {
        scope: destination,
        sourceScopeId: transactionSource.id,
        options,
        counts
      };
    });
  }
}

function duplicationOptions(input: ScopeDuplicationInput): ScopeDuplicationOptions {
  return {
    copyPlugins: input.copyPlugins,
    copyLanguage: input.copyLanguage,
    copyArchivePolicy: input.copyArchivePolicy,
    copyGroups: input.copyGroups,
    copyAccess: input.copyAccess,
    copyIdentityPluginConfig: input.copyIdentityPluginConfig
  };
}

function emptyCounts(): ScopeDuplicationCounts {
  return {
    pluginInstances: 0,
    pluginIdentityConfigs: 0,
    languagePackInstallations: 0,
    localePreferences: 0,
    scopeGroups: 0,
    roleAssignments: 0,
    permissionOverrides: 0,
    archiveScopePolicies: 0,
    archiveScopeEnrollments: 0
  };
}

function copyJson(value: Prisma.JsonValue): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}
