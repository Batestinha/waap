import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import { IdentityAccessService, type AccessPlane } from '../../platform/governance/authz/accessPlanes';
import { KnownAccountService, type KnownAccountClassification, type KnownAccountType } from '../../platform/governance/authz/knownAccounts';
import type { CommandContext, CommandResult, CommandRouter, RegisteredCommand } from './commandRouter';
import type { TranslateFn } from '../../platform/i18n';
import type { CommandPrincipal } from './commandMetadata';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../platform/tenancy/accountTenant';

interface HelpVisibility {
  classification: KnownAccountClassification;
  accessPlanes: AccessPlane[];
  principals: CommandPrincipal[];
  unavailableReason?: string | undefined;
}

export interface HelpAudience {
  knownType?: KnownAccountType | undefined;
  accessPlanes: AccessPlane[];
  principals?: CommandPrincipal[] | undefined;
}

export interface HelpCommandOptions {
  db?: PrismaClient | undefined;
  access?: IdentityAccessService | undefined;
  knownAccounts?: KnownAccountService | undefined;
  whatsAppAccountId?: string | undefined;
  runtimeBindingId?: string | undefined;
}

export function registerHelpCommand(router: CommandRouter, options: HelpCommandOptions = {}): void {
  const helper = new HelpCommand(router, options);
  router.register('help', '*', {
    plane: 'system',
    invocation: 'either',
    conversation: 'private_chat',
    mutation: 'none',
    help: {
      familyKey: 'core.help.family.system',
      familyOrder: 0,
      order: 10,
      usage: '/help',
      descriptionKey: 'core.help.description.help',
      hidden: true
    }
  }, async (context) => helper.handle(context));
}

export function buildHelpMessages(
  commands: RegisteredCommand[],
  audience: HelpAudience,
  t: TranslateFn
): string[] {
  const visibleCommands = commands
    .filter((command) => isCommandVisibleInHelp(command, audience))
    .sort(compareHelpCommands);

  if (visibleCommands.length === 0) {
    return [t('core.help.noneAvailable')];
  }

  const messages: string[] = [];
  let currentFamily = '';
  let currentLines: string[] = [];
  let entryNumber = 1;

  for (const command of visibleCommands) {
    const help = command.metadata.help;
    if (!help) {
      continue;
    }

    const family = t(help.familyKey);
    if (family !== currentFamily) {
      if (currentLines.length > 0) {
        messages.push([currentFamily, ...currentLines].join('\n'));
      }
      currentFamily = family;
      currentLines = [];
    }

    const dangerousSuffix = command.metadata.dangerous ? t('core.help.dangerousSuffix') : '';
    currentLines.push(`${entryNumber}. ${help.usage ?? formatCommand(command)} - ${t(help.descriptionKey)}${dangerousSuffix}`);
    entryNumber += 1;
  }

  if (currentLines.length > 0) {
    messages.push([currentFamily, ...currentLines].join('\n'));
  }

  return messages;
}

export function isCommandVisibleInHelp(
  command: RegisteredCommand,
  audience: HelpAudience
): boolean {
  const help = command.metadata.help;
  if (!help || help.hidden) {
    return false;
  }

  if (help.knownTypes) {
    return audience.knownType ? help.knownTypes.includes(audience.knownType) : false;
  }

  if (audience.knownType === 'bot_contact') {
    return false;
  }

  if (!hasRequiredPrincipal(command.metadata.requiredPrincipal, audience)) {
    return false;
  }

  const { accessPlanes } = audience;
  const hasBotAdmin = accessPlanes.includes('bot_admin');
  const hasGroupAdmin = accessPlanes.includes('group_admin');
  const hasGroupMember = hasGroupAdmin || accessPlanes.includes('group_member');

  if (command.metadata.plane === 'system') {
    return true;
  }

  switch (command.metadata.requiredAccessPlane) {
    case 'bot_admin':
      return hasBotAdmin;
    case 'group_admin':
      return hasGroupAdmin;
    case 'group_member':
      return hasGroupMember;
    case undefined:
      return command.metadata.plane === 'bot_admin' ? hasBotAdmin : hasGroupMember;
  }
}

function hasRequiredPrincipal(
  requiredPrincipal: CommandPrincipal | readonly CommandPrincipal[] | undefined,
  audience: { accessPlanes: AccessPlane[]; principals?: CommandPrincipal[] | undefined }
): boolean {
  if (!requiredPrincipal) {
    return true;
  }
  const required = Array.isArray(requiredPrincipal) ? requiredPrincipal : [requiredPrincipal];
  const principals = new Set(audience.principals ?? []);
  if (audience.accessPlanes.includes('bot_admin')) {
    principals.add('bot_admin');
  }
  return required.some((principal) => principals.has(principal));
}

export function compareHelpCommands(left: RegisteredCommand, right: RegisteredCommand): number {
  const leftHelp = left.metadata.help;
  const rightHelp = right.metadata.help;
  if (!leftHelp || !rightHelp) {
    return left.registrationOrder - right.registrationOrder;
  }

  return (
    (leftHelp.familyOrder ?? Number.MAX_SAFE_INTEGER) - (rightHelp.familyOrder ?? Number.MAX_SAFE_INTEGER) ||
    leftHelp.familyKey.localeCompare(rightHelp.familyKey) ||
    (leftHelp.order ?? left.registrationOrder) - (rightHelp.order ?? right.registrationOrder) ||
    left.registrationOrder - right.registrationOrder
  );
}

function formatCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

class HelpCommand {
  private readonly db: PrismaClient;
  private readonly access: IdentityAccessService;
  private readonly knownAccounts: KnownAccountService;
  private readonly whatsAppAccountId: string;
  private readonly runtimeBindingId: string;

  constructor(
    private readonly router: CommandRouter,
    options: HelpCommandOptions
  ) {
    this.db = options.db ?? prisma;
    this.whatsAppAccountId = resolveWhatsAppAccountId(options.whatsAppAccountId);
    this.runtimeBindingId = resolveRuntimeBindingId(options.runtimeBindingId, this.whatsAppAccountId);
    this.access = options.access ?? new IdentityAccessService(this.db, this.whatsAppAccountId, this.runtimeBindingId);
    this.knownAccounts = options.knownAccounts ?? new KnownAccountService(this.db, this.access, undefined, this.whatsAppAccountId, this.runtimeBindingId);
  }

  async handle(context: CommandContext): Promise<CommandResult> {
    const visibility = await this.resolveVisibility(context);
    if (!visibility.classification.known) {
      return { handled: true, response: { kind: 'none' } };
    }

    if (visibility.unavailableReason) {
      return { handled: true, text: visibility.unavailableReason };
    }

    const messages = buildHelpMessages(this.router.listCommands(), {
      knownType: visibility.classification.type,
      accessPlanes: visibility.accessPlanes,
      principals: visibility.principals
    }, context.t);
    return {
      handled: true,
      response: {
        kind: 'multi',
        responses: messages.map((text) => ({ kind: 'text', text }))
      }
    };
  }

  private async resolveVisibility(context: CommandContext): Promise<HelpVisibility> {
    if (context.message.context === 'private') {
      const classification = await this.classifyActor(context);
      return {
        classification,
        accessPlanes: classification.accessPlanes,
        principals: await this.resolvePrincipals(context, classification.accessPlanes)
      };
    }

    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: context.message.chatId
        }
      },
      include: { scopes: { take: 1 } }
    });

    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      const classification = await this.classifyActor(context);
      return {
        classification,
        accessPlanes: [],
        principals: await this.resolvePrincipals(context, classification.accessPlanes),
        unavailableReason: classification.known
          ? context.t('core.help.unavailableInGroup')
          : undefined
      };
    }

    await this.rememberGroupCaller(context);

    const scopeId = group.scopes[0]?.scopeId;
    const classification = await this.classifyActor(context, {
      groupId: group.id,
      ...(scopeId ? { scopeId } : {})
    });

    return {
      classification,
      accessPlanes: classification.accessPlanes,
      principals: await this.resolvePrincipals(context, classification.accessPlanes)
    };
  }

  private async classifyActor(
    context: CommandContext,
    scope: { scopeId?: string | undefined; groupId?: string | undefined } = {}
  ): Promise<KnownAccountClassification> {
    const wids = context.actor?.aliases ?? [context.message.senderWid];
    const classifications = await Promise.all(
      wids.map((wid) =>
        this.knownAccounts.classify({
          wid,
          transport: context.transport,
          ...scope
        })
      )
    );

    return classifications.sort(compareClassificationStrength)[0] ?? { known: false, accessPlanes: [] };
  }

  private async rememberGroupCaller(context: CommandContext): Promise<void> {
    try {
      const participants = await context.transport.getGroupParticipants(context.message.chatId);
      await this.access.syncManagedGroupParticipants(context.message.chatId, participants);
      return;
    } catch {
      // Fall back to recording the caller as a managed-group member when participant lookup is unavailable.
    }

    await this.access.rememberManagedGroupParticipant({
      wid: context.message.senderWid,
      chatId: context.message.chatId
    });
  }

  private async resolvePrincipals(context: CommandContext, accessPlanes: AccessPlane[]): Promise<CommandPrincipal[]> {
    const aliases = context.actor?.aliases ?? [context.message.senderWid];
    const principals = new Set<CommandPrincipal>();
    if (accessPlanes.includes('bot_admin')) {
      principals.add('bot_admin');
    }
    if (await this.db.whatsAppSession.findFirst({ where: { runtimeBindings: { some: { id: this.runtimeBindingId } }, wid: { in: aliases } } })) {
      principals.add('bound_owner');
    }
    const identity = await this.db.waIdentity.findFirst({
      where: {
        OR: [
          { wid: { in: aliases } },
          { aliases: { some: { wid: { in: aliases } } } }
        ]
      },
      include: {
        subowners: {
          where: { whatsAppAccountId: this.whatsAppAccountId },
          take: 1
        }
      }
    });
    if (activeSubownerStatus(identity) === 'ACTIVE') {
      principals.add('active_subowner');
    }
    return [...principals];
  }
}

function compareClassificationStrength(left: KnownAccountClassification, right: KnownAccountClassification): number {
  return classificationRank(right) - classificationRank(left);
}

function classificationRank(classification: KnownAccountClassification): number {
  if (classification.type === 'bot_admin') {
    return 3;
  }
  if (classification.type === 'bot_group') {
    return 2;
  }
  if (classification.type === 'bot_contact') {
    return 1;
  }
  return 0;
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}
