import type { ResolvedCommandMetadata } from '../../../adminBot/router/commandMetadata';
import type { MessageActor } from '../../identity/messageActor';
import type { NormalizedMessage } from '../../transport/transportTypes';
import type { CommandPreflight } from '../../../adminBot/router/commandRouter';
import type { RoutedCommandResult } from '../../../adminBot/router/commandRouter';

export type PluginCommandPreflight = (input: PluginCommandExecutionInput, options?: {
  includePreview?: boolean | undefined;
}) => Promise<CommandPreflight>;

export interface PluginCommandExecutionInput {
  body: string;
  message: NormalizedMessage;
  actor?: MessageActor | undefined;
  scopeId?: string | undefined;
  privateTargetId?: string | undefined;
  dispatchResponse?: boolean | undefined;
  approvedBinding?: string | undefined;
  operationId?: string | undefined;
  signal?: AbortSignal | undefined;
}

export interface PluginCommandExecutionResult {
  commandConversation?: import('../../../../packages/plugin-sdk/src/command-interaction').CommandConversationContext | undefined;
  commandBody: string;
  handled: boolean;
  metadata: ResolvedCommandMetadata;
  outcome?: RoutedCommandResult['outcome'];
  selection?: RoutedCommandResult['privateManagedTargetSelection'];
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  responseText?: string | undefined;
}
