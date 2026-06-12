import type { PrismaClient } from '@prisma/client';
import type { Logger } from 'pino';
import type { AppConfig } from '../../config';
import type { I18nService } from '../../core/i18n';
import type { PermissionManager } from '../../core/permissionManager/permissionManager';
import type { FlowEngine } from '../../flows/flowEngine';
import type { BotJobQueue } from '../../jobs/queue';
import type { CommandRouter } from '../../router/commandRouter';
import type { NormalizedMessage, PollVoteUpdate } from '../../wa/transportTypes';
import type { PluginManifest } from './manifest';
import type { PluginDataStore } from './manager/pluginDataStore';
import type { PluginAction } from './runtime/pluginActionTypes';
import type { PluginRuntimeContext } from './runtime/pluginRuntimeContext';

export interface PluginCommandContext {
  router: CommandRouter;
  permissions: PermissionManager;
  config: AppConfig;
  flowEngine: FlowEngine;
  queue: BotJobQueue;
  i18n: I18nService;
}

export interface BotPlugin {
  manifest: PluginManifest;
  registerCommands?(context: PluginCommandContext): void;
  registerHooks?(context: PluginRuntimeContext): PluginRuntimeHooks | void;
  lifecycle?: PluginLifecycleHooks | undefined;
}

export interface PluginBaseEvent {
  pluginId: string;
  scopeId: string;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  receivedAt: Date;
}

export interface PluginMessageEvent extends PluginBaseEvent {
  message: NormalizedMessage;
  actorWid: string;
  isCommandLike: boolean;
}

export interface PluginParticipantChangeEvent extends PluginBaseEvent {
  eventId: string;
  chatId: string;
  actorWid?: string | undefined;
  affectedWids: string[];
  action:
    | 'join'
    | 'leave'
    | 'add'
    | 'remove'
    | 'promote'
    | 'demote'
    | 'membership_request'
    | 'membership_approved'
    | 'membership_rejected'
    | 'unknown';
  raw?: unknown | undefined;
}

export interface PluginPollVotePluginEvent extends PluginBaseEvent {
  vote: PollVoteUpdate;
}

export interface PluginJobEvent extends PluginBaseEvent {
  jobName: string;
  payload: unknown;
  runAt: Date;
}

export interface PluginRuntimeHooks {
  onMessage?(event: PluginMessageEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onParticipantChange?(
    event: PluginParticipantChangeEvent
  ): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPollVote?(event: PluginPollVotePluginEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
  onPluginJob?(job: PluginJobEvent): Promise<PluginAction[] | void> | PluginAction[] | void;
}

export interface PluginLifecycleContext {
  pluginId: string;
  fromVersion?: string | undefined;
  toVersion: string;
  fromDataVersion?: string | undefined;
  toDataVersion?: string | undefined;
  logger: Logger;
  pluginDataStore: PluginDataStore;
  prisma?: PrismaClient | undefined;
  config?: Record<string, unknown> | undefined;
}

export interface PluginLifecycleHooks {
  onInstall?(ctx: PluginLifecycleContext): Promise<void>;
  onUpdate?(ctx: PluginLifecycleContext): Promise<void>;
  onRemove?(ctx: PluginLifecycleContext): Promise<void>;
  migrateData?(ctx: PluginLifecycleContext): Promise<void>;
}
