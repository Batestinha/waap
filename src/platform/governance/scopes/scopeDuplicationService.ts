import { usableProfileWhere } from '../units/sharedProfiles';
import { assignChatProfile, type ChatSelection } from '../crews/chatAssignments';
import {
  LocalePreferenceSubjectKind,
  Prisma,
  BotProfileKind,
  type PrismaClient
} from '@prisma/client';
import { prisma } from '../../db/prisma';
import { ActionRateLimiter } from '../../security/actionRateLimiter';

export interface ScopeDuplicationOptions {
  copyPlugins: boolean;
  copyLanguage: boolean;
  copyGroups: boolean;
  copyAccess: boolean;
  copyIdentityPluginConfig: boolean;
}

export interface ScopeDuplicationInput extends ScopeDuplicationOptions {
  sourceProfileId: string;
  name: string;
  assignTo?: ChatSelection;
}

export interface ScopeDuplicationCounts {
  pluginInstances: number;
  pluginIdentityConfigs: number;
  languagePackInstallations: number;
  localePreferences: number;
  scopeGroups: number;
}

export interface ScopeDuplicationResult {
  scope: {
    id: string;
    whatsAppAccountId: string | null;
    parentProfileId: string | null;
    kind: BotProfileKind;
    name: string;
  };
  sourceProfileId: string;
  options: ScopeDuplicationOptions;
  counts: ScopeDuplicationCounts;
}

export interface ScopeDuplicationContext {
  actorIdentityId: string;
  actorWid: string;
}

interface ScopeDuplicationServiceDeps {
  rateLimiter?: Pick<ActionRateLimiter, 'attempt'> | undefined;
  now?: (() => Date) | undefined;
}

export class ScopeDuplicationSourceNotFoundError extends Error {
  constructor(readonly sourceProfileId: string) {
    super(`Bot Profile not found: ${sourceProfileId}`);
    this.name = 'ScopeDuplicationSourceNotFoundError';
  }
}

export class ScopeDuplicationGlobalSourceError extends Error {
  constructor(readonly sourceProfileId: string) {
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
        id: input.sourceProfileId,
        ...ownerFilter
      },
      select: {
        id: true,
        kind: true
      }
    });
    if (!source) {
      throw new ScopeDuplicationSourceNotFoundError(input.sourceProfileId);
    }
    if (source.kind === BotProfileKind.GLOBAL) {
      throw new ScopeDuplicationGlobalSourceError(input.sourceProfileId);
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
      profileId: source.id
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
          parentProfileId: true,
          whatsAppAccountId: true,
          timezone: true,
          groupReadReceipts: true,
          privateReadReceipts: true,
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
          parentProfileId: transactionSource.parentProfileId,
          timezone: input.copyLanguage ? transactionSource.timezone : null,
          kind: transactionSource.kind,
          groupReadReceipts: transactionSource.groupReadReceipts,
          privateReadReceipts: transactionSource.privateReadReceipts,
          name: input.name,
          createdByIdentityId: transactionActor.id
        },
        select: {
          id: true,
          whatsAppAccountId: true,
          parentProfileId: true,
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

      if (input.copyLanguage && transactionSource.whatsAppAccountId) {
        const installations = await tx.languagePackInstallation.findMany({
          where: {
            whatsAppAccountId: transactionSource.whatsAppAccountId,
            scopeKind: LocalePreferenceSubjectKind.PROFILE,
            subjectId: transactionSource.id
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
              scopeKind: LocalePreferenceSubjectKind.PROFILE,
              subjectId: destination.id,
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
            subjectKind: LocalePreferenceSubjectKind.PROFILE,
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
              subjectKind: LocalePreferenceSubjectKind.PROFILE,
              subjectId: destination.id,
              locale: preference.locale
            }))
          });
          counts.localePreferences = copied.count;
        }
      }

      if (input.assignTo) {
        await assignChatProfile(tx, input.assignTo, destination.id, context.actorWid);
      }
      const options = duplicationOptions(input);
      await tx.auditLog.create({
        data: {
          actorIdentityId: transactionActor.id,
          action: 'scope.duplicated',
          targetJson: {
            sourceProfileId: transactionSource.id,
            destinationProfileId: destination.id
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
        sourceProfileId: transactionSource.id,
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
  };
}

function copyJson(value: Prisma.JsonValue): Prisma.InputJsonValue {
  return JSON.parse(JSON.stringify(value)) as Prisma.InputJsonValue;
}
