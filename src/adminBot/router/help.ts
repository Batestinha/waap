import { EnrollmentStatus, type PrismaClient } from '@prisma/client';
import { prisma } from '../../platform/db/prisma';
import {
  IdentityAccessService,
  type AccessPlane,
  type CurrentManagedGroupMembershipMode
} from '../../platform/governance/authz/accessPlanes';
import { KnownAccountService, type KnownAccountClassification, type KnownAccountType } from '../../platform/governance/authz/knownAccounts';
import type { CommandContext, CommandResult, CommandRouter, RegisteredCommand } from './commandRouter';
import type { TranslateFn } from '../../platform/i18n';
import type { CommandPrincipal } from './commandMetadata';
import { resolveRuntimeBindingId, resolveWhatsAppAccountId } from '../../platform/tenancy/accountTenant';
import type {
  PluginPermissionExplanation,
  PluginRuntimeCatalog
} from '../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { GroupCapabilities } from '../../platform/transport/transportTypes';
import {
  assistantHelpReferenceSchema,
  projectAssistantHelpSnapshot,
  resolveAssistantHelpSelection,
  type AssistantHelpReference,
  type AssistantHelpSnapshot
} from '../../platform/nlAssistant/helpTools';
import type { PluginAction } from '../../platform/pluginRuntime/runtime/pluginActionTypes';
import { PolicyEngine } from '../../platform/governance/authz/policyEngine';
import {
  buildHelpCatalog,
  type HelpCatalog,
  type HelpFeatureNode,
  type HelpLeafNode,
  type HelpTopicNode
} from './helpCatalog';
import {
  parseHelpQuery,
  resolveHelpMenu,
  resolveHelpQuery,
  type HelpQuerySelection,
  type ParsedHelpQuery
} from './helpQuery';
import { helpNavigationPage, renderHelpSelection } from './helpRenderer';
import { requireStableIdentityAddress, type MessageActor } from '../../platform/identity/messageActor';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { accessPlaneAvailable, requiredPrincipalAvailable } from './helpAvailability';
import {
  privateManagedTargetSelection,
  PrivateManagedTargetResolver,
  selectPrivateManagedTargetPrefix,
  type PrivateManagedTarget,
  type PrivateManagedTargetSelection
} from './privateManagedTargetResolver';
import { PluginScopeResolver } from '../../platform/pluginRuntime/runtime/pluginScopeResolver';
import type { HelpNavigationPromptStartInput } from './helpNavigationPrompt';

interface HelpVisibility {
  classification: KnownAccountClassification;
  accessPlanes: AccessPlane[];
  principals: CommandPrincipal[];
  surface: 'private' | 'group';
  actorIdentityId: string;
  query: ParsedHelpQuery;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  botCapabilities?: GroupCapabilities | undefined;
  unavailableReason?: string | undefined;
  privateManagedTargetSelection?: PrivateManagedTargetSelection | undefined;
  privateManagedTargetId?: string | undefined;
}

interface HelpActorPrincipal {
  identityId: string;
}

export interface HelpAudience {
  knownType?: KnownAccountType | undefined;
  accessPlanes: AccessPlane[];
  principals?: CommandPrincipal[] | undefined;
}

/**
 * Result returned by the account runtime's assistant adapter. HelpCommand
 * validates the reference against both the scoped snapshot and catalog before
 * rendering it. Omitting a selection requests the normal deterministic
 * ranked/root fallback while still allowing audit actions to be returned.
 */
export interface ScopedAssistantHelpResult {
  selection?: AssistantHelpReference | undefined;
  explanation?: string | undefined;
  pluginActions?: PluginAction[] | undefined;
}

/**
 * The callback receives a public projection of an already-filtered catalog.
 * The target fields exist for authorization/auditing in the trusted runtime;
 * they must not be forwarded into the assistant model context.
 */
export interface ScopedAssistantHelpInput {
  query: string;
  snapshot: AssistantHelpSnapshot;
  context: CommandContext;
  target: {
    surface: 'private' | 'group';
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
  };
}

export type ResolveScopedAssistantHelp = (
  input: ScopedAssistantHelpInput
) => Promise<ScopedAssistantHelpResult | undefined>;

export interface HelpCommandOptions {
  db?: PrismaClient | undefined;
  access?: IdentityAccessService | undefined;
  knownAccounts?: KnownAccountService | undefined;
  whatsAppAccountId?: string | undefined;
  runtimeBindingId?: string | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: CurrentManagedGroupMembershipMode | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
  hasCurrentManagedGroupMembership?: ((input: {
    actorIdentityId: string;
    scopeId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
    mode?: CurrentManagedGroupMembershipMode | undefined;
  }) => Promise<boolean>) | undefined;
  privateManagedTargetResolver?: PrivateManagedTargetResolver | undefined;
  resolveNaturalLanguageHelp?: ResolveScopedAssistantHelp | undefined;
  presentNavigation?: ((input: HelpNavigationPromptStartInput) => Promise<void>) | undefined;
  resolveScopedTranslation?: ((input: {
    context: CommandContext;
    scopeId: string;
  }) => Promise<{ locale: string; t: TranslateFn }>) | undefined;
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

  if (!requiredPrincipalAvailable(
    command.metadata.requiredPrincipal,
    audience.accessPlanes,
    audience.principals
  )) {
    return false;
  }
  return accessPlaneAvailable(
    command.metadata.requiredAccessPlane,
    command.metadata.plane,
    audience.accessPlanes
  );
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

export class HelpCommand {
  private readonly db: PrismaClient;
  private readonly access: IdentityAccessService;
  private readonly knownAccounts: KnownAccountService;
  private readonly whatsAppAccountId: string;
  private readonly runtimeBindingId: string;
  private readonly policy: PolicyEngine;
  private readonly privateManagedTargets: PrivateManagedTargetResolver;

  constructor(
    private readonly router: CommandRouter,
    private readonly options: HelpCommandOptions
  ) {
    this.db = options.db ?? prisma;
    this.whatsAppAccountId = resolveWhatsAppAccountId(options.whatsAppAccountId);
    this.runtimeBindingId = resolveRuntimeBindingId(options.runtimeBindingId, this.whatsAppAccountId);
    this.access = options.access ?? new IdentityAccessService(this.db, this.whatsAppAccountId, this.runtimeBindingId);
    this.knownAccounts = options.knownAccounts ?? new KnownAccountService(this.db, this.access, undefined, this.whatsAppAccountId, this.runtimeBindingId);
    this.policy = new PolicyEngine(this.db, this.whatsAppAccountId, this.runtimeBindingId);
    this.privateManagedTargets = options.privateManagedTargetResolver ?? new PrivateManagedTargetResolver(
      this.db,
      this.access,
      new PluginScopeResolver(this.db, this.whatsAppAccountId, this.runtimeBindingId),
      this.runtimeBindingId
    );
  }

  async handle(context: CommandContext): Promise<CommandResult> {
    const actor = helpActorPrincipal(context.actor);
    const visibility = await this.resolveVisibility(context, actor);
    if (!visibility.classification.known) {
      return { handled: true, response: { kind: 'none' } };
    }

    if (visibility.unavailableReason) {
      return { handled: true, text: visibility.unavailableReason };
    }
    if (visibility.privateManagedTargetSelection) {
      return {
        handled: true,
        response: { kind: 'none' },
        privateManagedTargetSelection: visibility.privateManagedTargetSelection
      };
    }

    const localizedContext = await this.localizedContext(context, visibility.scopeId);
    const catalog = await buildHelpCatalog({
      commands: this.router.listCommands(),
      manifests: this.options.catalog?.listManifests() ?? [],
      t: localizedContext.t,
      availability: {
        surface: visibility.surface,
        knownType: visibility.classification.type,
        accessPlanes: visibility.accessPlanes,
        principals: visibility.principals,
        actorIdentityId: visibility.actorIdentityId,
        ...(visibility.scopeId ? { scopeId: visibility.scopeId } : {}),
        ...(visibility.groupId ? { groupId: visibility.groupId } : {}),
        ...(visibility.groupWid ? { groupWid: visibility.groupWid } : {}),
        ...(visibility.botCapabilities ? { botCapabilities: visibility.botCapabilities } : {}),
        ...(this.options.catalog ? { catalog: this.options.catalog } : {}),
        explainPermission: this.options.explainPermission ?? ((input) => this.policy.explainIdentity(input)),
        hasCurrentManagedGroupMembership: this.options.hasCurrentManagedGroupMembership ??
          ((input) => this.access.hasCurrentManagedGroupMembershipForIdentity({
            identityId: input.actorIdentityId,
            ...(input.scopeId ? { scopeId: input.scopeId } : {}),
            ...(input.groupId ? { groupId: input.groupId } : {}),
            ...(input.groupWid ? { groupWid: input.groupWid } : {}),
            ...(input.mode ? { mode: input.mode } : {})
          }))
      }
    });
    const deterministicSelection = resolveHelpQuery(catalog, visibility.query);
    const assistant = await this.resolveNaturalLanguageSelection(
      localizedContext,
      visibility,
      catalog,
      deterministicSelection
    );
    const selection = resolveHelpMenu(catalog, assistant?.selection ?? deterministicSelection);
    const rendered = renderHelpSelection(catalog, selection, localizedContext.t);
    const text = assistant?.intro
      ? `${assistant.intro}\n\n${rendered}`
      : rendered;
    const navigation = helpNavigationPage(catalog, selection, localizedContext.t);
    if (navigation && this.options.presentNavigation) {
      const page = assistant?.intro
        ? { ...navigation, question: `${assistant.intro}\n\n${navigation.question}` }
        : navigation;
      try {
        await this.options.presentNavigation({
          message: localizedContext.message,
          actor: requiredHelpActor(localizedContext.actor),
          page,
          t: localizedContext.t,
          ...(visibility.privateManagedTargetId
            ? { privateManagedTargetId: visibility.privateManagedTargetId }
            : {})
        } satisfies HelpNavigationPromptStartInput);
        return {
          handled: true,
          response: { kind: 'none' },
          ...(assistant?.pluginActions?.length ? { pluginActions: assistant.pluginActions } : {})
        };
      } catch {
        if (localizedContext.message.context === 'group') {
          return {
            handled: true,
            response: {
              kind: 'text',
              text: localizedContext.t('core.help.privateDeliveryFailed'),
              chatId: localizedContext.message.chatId,
              disablePrivateDeliveryFallback: true
            },
            ...(assistant?.pluginActions?.length ? { pluginActions: assistant.pluginActions } : {})
          };
        }
        // Deterministic text remains the authoritative fallback when prompt delivery fails.
      }
    }
    return {
      handled: true,
      response: { kind: 'text', text, disablePrivateDeliveryFallback: true },
      ...(assistant?.pluginActions?.length ? { pluginActions: assistant.pluginActions } : {})
    };
  }

  private async resolveNaturalLanguageSelection(
    context: CommandContext,
    visibility: HelpVisibility,
    catalog: HelpCatalog,
    deterministicSelection: HelpQuerySelection
  ): Promise<{
    selection: HelpQuerySelection;
    intro?: string | undefined;
    pluginActions?: PluginAction[] | undefined;
  } | undefined> {
    const callback = this.options.resolveNaturalLanguageHelp;
    if (!callback || !visibility.query.query || deterministicSelection.exact) {
      return undefined;
    }

    const snapshot = projectAssistantHelpSnapshot(catalog);
    let result: ScopedAssistantHelpResult | undefined;
    try {
      result = await callback({
        query: visibility.query.query,
        snapshot,
        context,
        target: {
          surface: visibility.surface,
          ...(visibility.scopeId ? { scopeId: visibility.scopeId } : {}),
          ...(visibility.groupId ? { groupId: visibility.groupId } : {}),
          ...(visibility.groupWid ? { groupWid: visibility.groupWid } : {})
        }
      });
    } catch {
      return undefined;
    }
    if (!result) {
      return undefined;
    }

    const parsed = assistantHelpReferenceSchema.safeParse(result.selection);
    if (!parsed.success) {
      return result.pluginActions?.length
        ? { selection: deterministicSelection, pluginActions: result.pluginActions }
        : undefined;
    }
    const reference = parsed.data;
    const selection = selectionForAssistantReference(catalog, snapshot, reference, visibility.query.page);
    if (!selection) {
      return result.pluginActions?.length
        ? { selection: deterministicSelection, pluginActions: result.pluginActions }
        : undefined;
    }
    const deterministicExplanation = assistantSelectionSummary(selection);
    const proposedExplanation = result.explanation?.trim();
    const explanation = proposedExplanation === deterministicExplanation
      ? proposedExplanation
      : deterministicExplanation;
    return {
      selection,
      intro: context.t('core.help.assistantMatch', {
        title: assistantSelectionTitle(selection),
        explanation
      }),
      ...(result.pluginActions?.length ? { pluginActions: result.pluginActions } : {})
    };
  }

  private async resolveVisibility(
    context: CommandContext,
    actor: HelpActorPrincipal
  ): Promise<HelpVisibility> {
    const query = parseHelpQuery(context.command.args);
    const actorVisibility = helpVisibilityActor(actor);
    if (context.message.context === 'private') {
      const classification = await this.classifyActor(context, actor);
      if (!classification.known) {
        return {
          classification,
          accessPlanes: classification.accessPlanes,
          principals: await this.resolvePrincipals(actor, classification.accessPlanes),
          surface: 'private',
          ...actorVisibility,
          query,
          ...(context.scopeId ? { scopeId: context.scopeId } : {})
        };
      }

      const targets = await this.privateManagedTargets.list({
        actorIdentityId: actor.identityId,
        collapseCommunities: true
      });
      const explicitTarget = selectPrivateManagedTargetPrefix(targets, query.query);
      if (context.privateManagedTargetId) {
        const selectedTarget = targets.find((target) => target.id === context.privateManagedTargetId);
        if (selectedTarget) {
          const selectedPrefix = explicitTarget.kind === 'ambiguous' &&
              explicitTarget.targets.some((target) => target.id === selectedTarget.id)
            ? selectPrivateManagedTargetPrefix([selectedTarget], query.query)
            : undefined;
          return this.privateManagedTargetVisibility(context, actor, selectedTarget, {
            ...query,
            query: selectedPrefix?.kind === 'selected'
              ? selectedPrefix.remainingText
              : query.query
          });
        }
        return {
          classification,
          accessPlanes: classification.accessPlanes,
          principals: await this.resolvePrincipals(actor, classification.accessPlanes),
          surface: 'private',
          ...actorVisibility,
          query,
          unavailableReason: context.t('core.guard.privateManagedTargetUnavailable')
        };
      }
      if (explicitTarget.kind === 'selected') {
        return this.privateManagedTargetVisibility(context, actor, explicitTarget.target, {
          ...query,
          query: explicitTarget.remainingText
        });
      }
      if (explicitTarget.kind === 'ambiguous') {
        return {
          classification,
          accessPlanes: classification.accessPlanes,
          principals: await this.resolvePrincipals(actor, classification.accessPlanes),
          surface: 'private',
          ...actorVisibility,
          query,
          privateManagedTargetSelection: privateManagedTargetSelection(explicitTarget.targets)
        };
      }
      // A platform administrator keeps the platform catalog as the default,
      // but may explicitly prefix a human group/community name to inspect the
      // same scoped catalog that ingress and execution use for that target.
      if (classification.accessPlanes.includes('bot_admin')) {
        return {
          classification,
          accessPlanes: classification.accessPlanes,
          principals: await this.resolvePrincipals(actor, classification.accessPlanes),
          surface: 'private',
          ...actorVisibility,
          query,
          ...(context.scopeId ? { scopeId: context.scopeId } : {})
        };
      }
      if (targets.length === 1) {
        return this.privateManagedTargetVisibility(context, actor, targets[0]!, query);
      }
      if (targets.length > 1) {
        return {
          classification,
          accessPlanes: classification.accessPlanes,
          principals: await this.resolvePrincipals(actor, classification.accessPlanes),
          surface: 'private',
          ...actorVisibility,
          query,
          privateManagedTargetSelection: privateManagedTargetSelection(targets)
        };
      }
      return {
        classification,
        accessPlanes: classification.accessPlanes,
        principals: await this.resolvePrincipals(actor, classification.accessPlanes),
        surface: 'private',
        ...actorVisibility,
        query
      };
    }

    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId: context.message.chatId
        }
      },
      include: { scopes: { take: 2, orderBy: { id: 'asc' } } }
    });

    if (!group || group.enrollmentStatus !== EnrollmentStatus.ENROLLED) {
      const classification = await this.classifyActor(context, actor);
      return {
        classification,
        accessPlanes: [],
        principals: await this.resolvePrincipals(actor, classification.accessPlanes),
        surface: 'group',
        ...actorVisibility,
        query,
        unavailableReason: classification.known
          ? context.t('core.help.unavailableInGroup')
          : undefined
      };
    }

    await this.rememberGroupCaller(context);

    const scopeId = context.scopeId
      ?? (group.scopes.length === 1 ? group.scopes[0]?.scopeId : undefined);
    const groupId = context.groupId ?? group.id;
    const groupWid = context.groupWid ?? group.chatId;
    const classification = await this.classifyActor(context, actor, {
      groupId,
      ...(scopeId ? { scopeId } : {})
    });

    const botCapabilities = await context.transport.getGroupCapabilities(context.message.chatId).catch(() => undefined);
    return {
      classification,
      accessPlanes: classification.accessPlanes,
      principals: await this.resolvePrincipals(actor, classification.accessPlanes),
      surface: 'group',
      ...actorVisibility,
      query,
      ...(scopeId ? { scopeId } : {}),
      groupId,
      groupWid,
      ...(botCapabilities ? { botCapabilities } : {})
    };
  }

  private async privateManagedTargetVisibility(
    context: CommandContext,
    actor: HelpActorPrincipal,
    target: PrivateManagedTarget,
    query: ParsedHelpQuery
  ): Promise<HelpVisibility> {
    const classification = await this.classifyActor(context, actor, {
      scopeId: target.scopeId,
      groupId: target.groupId
    });
    const botCapabilities = await context.transport.getGroupCapabilities(target.groupWid).catch(() => undefined);
    return {
      classification,
      accessPlanes: classification.accessPlanes,
      principals: await this.resolvePrincipals(actor, classification.accessPlanes),
      surface: 'private',
      ...helpVisibilityActor(actor),
      query,
      scopeId: target.scopeId,
      groupId: target.groupId,
      groupWid: target.groupWid,
      privateManagedTargetId: target.id,
      ...(botCapabilities ? { botCapabilities } : {})
    };
  }

  private async localizedContext(
    context: CommandContext,
    scopeId: string | undefined
  ): Promise<CommandContext> {
    if (!scopeId || !this.options.resolveScopedTranslation) {
      return context;
    }
    try {
      const translation = await this.options.resolveScopedTranslation({ context, scopeId });
      return {
        ...context,
        locale: translation.locale,
        t: translation.t
      };
    } catch {
      return context;
    }
  }

  private async classifyActor(
    context: CommandContext,
    actor: HelpActorPrincipal,
    scope: { scopeId?: string | undefined; groupId?: string | undefined } = {}
  ): Promise<KnownAccountClassification> {
    return this.knownAccounts.classifyIdentity({
      identityId: actor.identityId,
      transport: context.transport,
      ...scope
    });
  }

  private async rememberGroupCaller(context: CommandContext): Promise<void> {
    try {
      const participants = await context.transport.getGroupParticipants(context.message.chatId);
      await this.access.syncManagedGroupParticipants(context.message.chatId, participants);
      return;
    } catch {
      // Fall back to recording the caller as a managed-group member when participant lookup is unavailable.
    }

    const actor = requireStableIdentityAddress(requiredHelpActor(context.actor));
    await this.access.rememberManagedGroupParticipantForIdentity({
      identityId: actor.identityId,
      chatId: context.message.chatId
    });
  }

  private async resolvePrincipals(
    actor: HelpActorPrincipal,
    accessPlanes: AccessPlane[]
  ): Promise<CommandPrincipal[]> {
    return resolveHelpPrincipals({
      db: this.db,
      whatsAppAccountId: this.whatsAppAccountId,
      runtimeBindingId: this.runtimeBindingId,
      actorIdentityId: actor.identityId,
      accessPlanes
    });
  }
}

function requiredHelpActor(actor: MessageActor | undefined): MessageActor {
  if (!actor) {
    throw new Error('Authoritative identity address is required for help navigation.');
  }
  return actor;
}

function helpActorPrincipal(actor: MessageActor | undefined): HelpActorPrincipal {
  if (!actor) {
    throw new Error('Authoritative identity is required for help authorization.');
  }
  const address = requireStableIdentityAddress(actor);
  return { identityId: address.identityId };
}

function helpVisibilityActor(actor: HelpActorPrincipal): Pick<HelpVisibility, 'actorIdentityId'> {
  return {
    actorIdentityId: actor.identityId
  };
}

export async function resolveHelpPrincipals(input: {
  db: PrismaClient;
  whatsAppAccountId: string;
  runtimeBindingId: string;
  actorIdentityId: string;
  accessPlanes: AccessPlane[];
}): Promise<CommandPrincipal[]> {
  const actorIdentityId = input.actorIdentityId.trim();
  const principals = new Set<CommandPrincipal>();
  if (input.accessPlanes.includes('bot_admin')) {
    principals.add('bot_admin');
  }
  const boundSession = await input.db.whatsAppSession.findFirst({
    where: {
      runtimeBindings: { some: { id: input.runtimeBindingId } }
    },
    select: { wid: true }
  });
  const boundIdentity = boundSession?.wid
    ? await new IdentityAddressService(input.db).resolveStableIdentity(boundSession.wid).catch(() => null)
    : null;
  if (boundIdentity?.identityId === actorIdentityId) {
    principals.add('bound_owner');
  }
  const identity = actorIdentityId
    ? await input.db.waIdentity.findUnique({
        where: { id: actorIdentityId },
        include: {
          subowners: {
            where: { whatsAppAccountId: input.whatsAppAccountId },
            take: 1
          }
        }
      })
    : null;
  if (activeSubownerStatus(identity) === 'ACTIVE') {
    principals.add('active_subowner');
  }
  return [...principals];
}

function activeSubownerStatus(identity: unknown): string | undefined {
  const shaped = identity as {
    subowner?: { status?: string } | null;
    subowners?: Array<{ status?: string }>;
  } | null | undefined;
  return shaped?.subowners?.[0]?.status ?? shaped?.subowner?.status;
}

function selectionForAssistantReference(
  catalog: HelpCatalog,
  snapshot: AssistantHelpSnapshot,
  reference: AssistantHelpReference,
  page: number
): HelpQuerySelection | undefined {
  if (!resolveAssistantHelpSelection(snapshot, reference)) {
    return undefined;
  }
  const feature = catalog.features.find((candidate) => candidate.featureId === reference.featureId);
  if (!feature) {
    return undefined;
  }
  if (!reference.topicId) {
    return assistantFeatureSelection(feature, page);
  }
  const topic = feature.topics.find((candidate) => candidate.topicId === reference.topicId);
  if (!topic) {
    return undefined;
  }
  if (!reference.leafId) {
    return assistantTopicSelection(feature, topic, page);
  }
  const leaf = topic.leaves.find((candidate) => candidate.leafId === reference.leafId);
  return leaf ? assistantLeafSelection(feature, topic, leaf) : undefined;
}

function assistantFeatureSelection(feature: HelpFeatureNode, page: number): HelpQuerySelection {
  return { kind: 'feature', feature, page, exact: false };
}

function assistantTopicSelection(
  feature: HelpFeatureNode,
  topic: HelpTopicNode,
  page: number
): HelpQuerySelection {
  return { kind: 'topic', feature, topic, page, exact: false };
}

function assistantLeafSelection(
  feature: HelpFeatureNode,
  topic: HelpTopicNode,
  leaf: HelpLeafNode
): HelpQuerySelection {
  return { kind: 'leaf', feature, topic, leaf, page: 1, exact: true };
}

function assistantSelectionTitle(selection: HelpQuerySelection): string {
  switch (selection.kind) {
    case 'feature':
      return selection.feature.title;
    case 'topic':
      return selection.topic.title;
    case 'leaf':
      return selection.leaf.title;
    case 'root':
    case 'matches':
      return '';
  }
}

function assistantSelectionSummary(selection: HelpQuerySelection): string {
  switch (selection.kind) {
    case 'feature':
      return selection.feature.summary;
    case 'topic':
      return selection.topic.summary;
    case 'leaf':
      return selection.leaf.description;
    case 'root':
    case 'matches':
      return '';
  }
}
