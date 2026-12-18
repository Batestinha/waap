import type { ParsedCommand } from './command-parser';
import type { NormalizedMessage, TransportAdapter } from './transport';
import type { MessageActor } from './message-actor';
import type { TranslateFn } from './i18n';
import type { PluginAction } from './actions';
import type { MessageSlotRef } from './message-slot';
import type { UserFacingText } from './user-text';
import type { ResolvedCommandTargets } from './command-targets';
import type { CommandMetadata, ResolvedCommandMetadata } from './command-metadata';
import type { CommandAudience, CommandConversationContext } from './command-interaction';

export function parseBoolean(input: string | undefined): boolean | undefined {
  if (!input) return undefined;
  const normalized = input.toLowerCase();
  if (['on', 'true', 'yes', '1', 'enabled'].includes(normalized)) return true;
  if (['off', 'false', 'no', '0', 'disabled'].includes(normalized)) return false;
  return undefined;
}

export type CommandResponse =
  | { kind: 'none' }
  | {
      kind: 'text';
      text: UserFacingText;
      chatId?: string | undefined;
      quotedMessageId?: string | undefined;
      disablePrivateDeliveryFallback?: boolean | undefined;
      messageSlot?: MessageSlotRef | undefined;
      /** Defaults to the command's result audience; notices stay in the invoking chat. */
      audience?: CommandAudience | undefined;
    }
  | { kind: 'multi'; responses: CommandResponse[] };

export interface PrivateManagedTargetChoice {
  id: string;
  label: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
}

export interface PrivateManagedTargetSelection {
  choices: PrivateManagedTargetChoice[];
  question?: string | undefined;
}

export interface CommandRouteInput {
  message: NormalizedMessage;
  command: ParsedCommand;
  transport: TransportAdapter;
  actor?: MessageActor | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  privateManagedTargetId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface CommandContext extends CommandRouteInput {
  unitId?: string | undefined;
  profileId?: string | undefined;
  commandConversation?: CommandConversationContext | undefined;
  locale: string;
  t: TranslateFn;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
}

export interface CommandResult {
  handled: boolean;
  outcome?: 'executed' | 'denied' | 'needs_input' | 'failed' | 'unhandled' | undefined;
  text?: UserFacingText;
  /** Attachments for `text`, when the handler does not build `response` itself. */
  messageSlot?: MessageSlotRef | undefined;
  response?: CommandResponse | undefined;
  pluginActions?: PluginAction[] | undefined;
  privateManagedTargetSelection?: PrivateManagedTargetSelection | undefined;
}

export type CommandHandler = (context: CommandContext) => Promise<CommandResult>;

export interface RoutedCommandResult extends CommandResult {
  commandConversation?: CommandConversationContext | undefined;
  metadata: ResolvedCommandMetadata;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  targets?: ResolvedCommandTargets | undefined;
  remainingArgs?: string[] | undefined;
}

export interface RegisteredCommand {
  namespace: string;
  subcommand: string;
  metadata: ResolvedCommandMetadata;
  registrationOrder: number;
  dynamicAliasOwner?: string | undefined;
}

export interface AtomicCommandNamespaceAlias {
  namespace: string;
  metadata: CommandMetadata;
  handler: CommandHandler;
}

/** Registration capabilities; routing and authorization belong to the host. */
export interface PluginCommandRouter {
  register(namespace: string, subcommand: string, handler: CommandHandler): void;
  register(namespace: string, subcommand: string, metadata: CommandMetadata, handler: CommandHandler): void;
  replaceNamespaceAliasesAtomically(owner: string, aliases: readonly AtomicCommandNamespaceAlias[]): void;
  listCommands(): RegisteredCommand[];
}

export function requireScopeId(context: Pick<CommandContext, 'targets' | 'scopeId'>): string {
  const scopeId = context.targets?.scope?.id ?? context.scopeId;
  if (!scopeId) throw new Error('This plugin command requires a managed group scope.');
  return scopeId;
}

export function requireUnitId(context: Pick<CommandContext, 'targets' | 'unitId'>): string {
  const unitId = context.unitId ?? context.targets?.scope?.id;
  if (!unitId) throw new Error('This plugin command requires a managed group scope.');
  return unitId;
}
