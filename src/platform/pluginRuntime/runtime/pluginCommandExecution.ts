import type { ResolvedCommandMetadata } from '../../../adminBot/router/commandMetadata';
import type { MessageActor } from '../../identity/messageActor';
import type { NormalizedMessage } from '../../transport/transportTypes';

export interface PluginCommandExecutionInput {
  body: string;
  message: NormalizedMessage;
  actor?: MessageActor | undefined;
  scopeId?: string | undefined;
  dispatchResponse?: boolean | undefined;
  signal?: AbortSignal | undefined;
}

export interface PluginCommandExecutionResult {
  commandBody: string;
  handled: boolean;
  metadata: ResolvedCommandMetadata;
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  responseText?: string | undefined;
}
