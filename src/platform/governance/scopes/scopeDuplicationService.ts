import { copyProfileArchiveSettings } from '../../chatArchive/archivePolicyTransfer';
import { assignChatProfile, type ChatSelection } from '../crews/chatAssignments';
import { readProfilesMode } from '../units/unitResolver';
import {
  ConfigRestartRequirement,
  LocalePreferenceSubjectKind,
  Prisma,
  BotProfileKind,
  type PrismaClient
} from '@prisma/client';
import type { ChatArchivePolicy } from '../../chatArchive/chatArchiveService';
import { CHAT_ARCHIVE_POLICY_SETTING_KEY } from '../../config/configModel';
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
  private readonly now: () => Date;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string,
    runtimeBindingId: string,
    deps: ScopeDuplicationServiceDeps = {}
  ) {
    this.rateLimiter = deps.rateLimiter ?? new ActionRateLimiter(db, 60_000, runtimeBindingId);
    this.now = deps.now ?? (() => new Date());
  }

  async duplicate(input: ScopeDuplicationInput, context: ScopeDuplicationContext): Promise<ScopeDuplicationResult> {
    const shared = input.assignTo && (await readProfilesMode(this.db)).v2;
    const ownerFilter = shared ? {} : { whatsAppAccountId: this.whatsAppAccountId };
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
          kind: true,
          memberCollection: true
        }
      });
      if (!transactionSource) {
        throw new ScopeDuplicationSourceNotFoundError(source.id);
      }
      if (transactionSource.kind === BotProfileKind.GLOBAL) {
        throw new ScopeDuplicationGlobalSourceError(source.id);
      }

      const now = this.now();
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
          memberCollection: transactionSource.memberCollection,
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

      if (input.copyGroups) {
        const groupLinks = await tx.chatProfile.findMany({
          where: {
            botProfileId: transactionSource.id,
            directlyAttached: true,
            inheritedFromCommunityGroupId: null,
            group: {
              binding: {
                whatsAppAccountId: this.whatsAppAccountId
              }
            }
          },
          select: {
            groupId: true
          }
        });
        if (groupLinks.length > 0) {
          const copied = await tx.chatProfile.createMany({
            data: groupLinks.map((link) => ({
              botProfileId: destination.id,
              groupId: link.groupId,
              directlyAttached: true,
              inheritedFromCommunityGroupId: null
            }))
          });
          counts.scopeGroups = copied.count;
        }
      }

      if (input.copyAccess) {
        const activeRoleAssignments = await tx.roleAssignment.findMany({
          where: {
            scopeId: transactionSource.id,
            revokedAt: null,
            OR: [
              { expiresAt: null },
              { expiresAt: { gt: now } }
            ]
          },
          select: {
            identityId: true,
            roleId: true,
            grantedByIdentityId: true,
            expiresAt: true
          }
        });
        if (activeRoleAssignments.length > 0) {
          const copied = await tx.roleAssignment.createMany({
            data: activeRoleAssignments.map((assignment) => ({
              identityId: assignment.identityId,
              roleId: assignment.roleId,
              scopeId: destination.id,
              grantedByIdentityId: assignment.grantedByIdentityId,
              expiresAt: assignment.expiresAt
            }))
          });
          counts.roleAssignments = copied.count;
        }

        const activePermissionOverrides = await tx.permissionOverride.findMany({
          where: {
            scopeId: transactionSource.id,
            OR: [
              { expiresAt: null },
              { expiresAt: { gt: now } }
            ]
          },
          select: {
            identityId: true,
            permissionId: true,
            effect: true,
            expiresAt: true
          }
        });
        if (activePermissionOverrides.length > 0) {
          const copied = await tx.permissionOverride.createMany({
            data: activePermissionOverrides.map((override) => ({
              identityId: override.identityId,
              permissionId: override.permissionId,
              scopeId: destination.id,
              effect: override.effect,
              expiresAt: override.expiresAt
            }))
          });
          counts.permissionOverrides = copied.count;
        }
      }

      if (input.copyArchivePolicy && input.assignTo) {
        counts.archiveScopePolicies = Number(await copyProfileArchiveSettings(tx, transactionSource.whatsAppAccountId,
          transactionSource.id, this.whatsAppAccountId, destination.id));
      } else if (input.copyArchivePolicy) {
        const archiveCopy = remapArchivePolicy(
          context.archivePolicy,
          transactionSource.id,
          destination.id,
          !input.assignTo
        );
        counts.archiveScopePolicies = archiveCopy.copiedScopePolicy ? 1 : 0;
        counts.archiveScopeEnrollments = archiveCopy.copiedScopeEnrollment ? 1 : 0;
        if (archiveCopy.changed) {
          await tx.runtimeSetting.upsert({
            where: {
              whatsAppAccountId_key: {
                whatsAppAccountId: this.whatsAppAccountId,
                key: CHAT_ARCHIVE_POLICY_SETTING_KEY
              }
            },
            create: {
              whatsAppAccountId: this.whatsAppAccountId,
              key: CHAT_ARCHIVE_POLICY_SETTING_KEY,
              valueJson: archiveCopy.policy as Prisma.InputJsonValue,
              restartRequirement: ConfigRestartRequirement.NO_RESTART,
              description: 'Live chat archive policy for this account.'
            },
            update: {
              valueJson: archiveCopy.policy as Prisma.InputJsonValue,
              restartRequirement: ConfigRestartRequirement.NO_RESTART,
              description: 'Live chat archive policy for this account.'
            }
          });
        }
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

function remapArchivePolicy(
  policy: ChatArchivePolicy,
  sourceScopeId: string,
  destinationScopeId: string,
  includeEnrollment = true
): {
  policy: ChatArchivePolicy;
  changed: boolean;
  copiedScopePolicy: boolean;
  copiedScopeEnrollment: boolean;
} {
  const sourcePolicy = policy.scopePolicies?.[sourceScopeId];
  const sourceExplicitlyIncluded = includeEnrollment && (policy.scopeIds ?? []).includes(sourceScopeId);
  const scopePolicies = { ...(policy.scopePolicies ?? {}) };
  if (sourcePolicy) {
    scopePolicies[destinationScopeId] = { ...sourcePolicy };
  }
  const scopeIds = sourceExplicitlyIncluded
    ? [...new Set([...(policy.scopeIds ?? []), destinationScopeId])]
    : [...(policy.scopeIds ?? [])];
  return {
    policy: {
      ...policy,
      scopeIds,
      scopePolicies
    },
    changed: Boolean(sourcePolicy || sourceExplicitlyIncluded),
    copiedScopePolicy: Boolean(sourcePolicy),
    copiedScopeEnrollment: sourceExplicitlyIncluded
  };
}
