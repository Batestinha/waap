import type { PluginAction } from '../../../platform/pluginRuntime/runtime/pluginActionTypes';
import type { PluginRuntimeContext } from '../../../platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { PluginParticipantChangeEvent, PluginRuntimeHooks } from '../../../platform/pluginRuntime/types';
import { addSeconds } from '../shared';
import { planModerationActions } from './actionPlanner';
import { parseModerationConfig } from './config';
import { countJoinInWindow, countMessageInWindow } from './floodStore';
import { evaluateMessageRules, type ModerationViolation } from './ruleEngine';
import { addWarning, pruneExpiredWarnings } from './warningStore';

export function createModerationHooks(context: PluginRuntimeContext): PluginRuntimeHooks {
  return {
    async onMessage(event) {
      const config = parseModerationConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !event.groupWid) {
        return;
      }

      const violations = evaluateMessageRules(config, event.message);
      const t = await context.i18n.translatorForIdentity(event.actorWid, event.scopeId);
      if (config.flood.enabled) {
        const count = await countMessageInWindow({
          ephemeralStore: context.ephemeralStore,
          scopeId: event.scopeId,
          userWid: event.actorWid,
          windowSeconds: config.flood.windowSeconds,
          now: event.receivedAt
        });
        if (count > config.flood.maxMessages) {
          violations.push({
            source: 'flood',
            reason: `Flood threshold exceeded: ${count}/${config.flood.maxMessages}`,
            policy: config.flood.policy
          });
        }
      }

      const actions: PluginAction[] = [];
      for (const violation of violations) {
        const warnings = shouldWarn(violation)
          ? await addWarning({
              dataStore: context.dataStore,
              scopeId: event.scopeId,
              userWid: event.actorWid,
              reason: violation.reason,
              source: violation.source,
              messageId: event.message.id,
              ttlDays: config.warningTtlDays,
              now: event.receivedAt
            })
          : [];
        actions.push(...planModerationActions({
          config,
          scopeId: event.scopeId,
          groupWid: event.groupWid,
          actorWid: event.actorWid,
          messageId: event.message.id,
          warningCount: warnings.length,
          violation,
          t
        }));
      }
      return actions;
    },

    async onParticipantChange(event) {
      const config = parseModerationConfig(await context.configFor(event.scopeId, event.actorWid));
      if (!config.enabled || !config.raid.enabled || !event.groupWid || !isJoinLike(event)) {
        return;
      }
      const actions: PluginAction[] = [];
      for (const _wid of event.affectedWids) {
        const count = await countJoinInWindow({
          ephemeralStore: context.ephemeralStore,
          scopeId: event.scopeId,
          windowSeconds: config.raid.windowSeconds,
          now: event.receivedAt
        });
        if (count >= config.raid.maxJoins) {
          actions.push({
            type: 'audit.record',
            action: 'moderation.raid.detected',
            targetJson: { scopeId: event.scopeId, groupWid: event.groupWid },
            metadataJson: { joinCount: count, dryRun: config.dryRun }
          });
          if (!config.dryRun) {
            actions.push({
              type: 'group.lockMessages',
              groupWid: event.groupWid,
              reason: 'Raid threshold exceeded'
            });
            if (config.raid.revokeInvite) {
              actions.push({
                type: 'group.revokeInvite',
                groupWid: event.groupWid,
                reason: 'Raid threshold exceeded'
              });
            }
            actions.push({
              type: 'plugin.enqueueJob',
              pluginId: context.pluginId,
              jobName: 'raid.unlock',
              scopeId: event.scopeId,
              runAt: addSeconds(event.receivedAt, config.raid.lockDurationSeconds),
              payload: { groupWid: event.groupWid }
            });
          }
          break;
        }
      }
      return actions;
    },

    async onPluginJob(job) {
      if (job.jobName === 'raid.unlock' || job.jobName === 'temporary.lock.expire') {
        const groupWid = groupWidFromPayload(job.payload) ?? job.groupWid;
        return groupWid
          ? [{
              type: 'group.unlockMessages',
              groupWid,
              reason: job.jobName
            }]
          : [{
              type: 'audit.record',
              action: 'moderation.lock.unlock.skipped',
              metadataJson: { reason: 'missing groupWid', jobName: job.jobName }
            }];
      }
      if (job.jobName === 'warning.expire') {
        const payload = warningPayload(job.payload);
        if (!payload) {
          return;
        }
        const removed = await pruneExpiredWarnings(context.dataStore, payload.scopeId, payload.userWid);
        return [{
          type: 'audit.record',
          action: 'moderation.warning.expired',
          targetJson: payload,
          metadataJson: { removed }
        }];
      }
    }
  };
}

function shouldWarn(violation: ModerationViolation): boolean {
  return ['warn', 'delete-and-warn', 'remove-after-warning-limit'].includes(violation.policy);
}

function isJoinLike(event: PluginParticipantChangeEvent): boolean {
  return event.action === 'join' || event.action === 'add' || event.action === 'membership_approved';
}

function groupWidFromPayload(payload: unknown): string | undefined {
  return payload && typeof payload === 'object' && typeof (payload as { groupWid?: unknown }).groupWid === 'string'
    ? (payload as { groupWid: string }).groupWid
    : undefined;
}

function warningPayload(payload: unknown): { scopeId: string; userWid: string } | undefined {
  if (!payload || typeof payload !== 'object') {
    return undefined;
  }
  const record = payload as { scopeId?: unknown; userWid?: unknown };
  return typeof record.scopeId === 'string' && typeof record.userWid === 'string'
    ? { scopeId: record.scopeId, userWid: record.userWid }
    : undefined;
}
