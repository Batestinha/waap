import { createHash } from 'node:crypto';
import Redis from 'ioredis';
import type { PluginAction } from '@waaps/plugin-sdk';

/**
 * 12-09: a deferred plugin action replays only while it is still the latest instruction for its target. A lock deferred
 * past its unlock, or a removal deferred past the re-add, would otherwise replay after the action that undid it and
 * leave the group locked or the member out. Every deferrable action on a target marks a new intent; a replay whose
 * intent is no longer the latest is dropped as superseded. Targets are global (a group, a member of a group, a
 * message), so an action of another plugin or crew bot on the same target supersedes too.
 */
export interface ActionIntents {
  mark(target: string, token: string): Promise<void>;
  latest(target: string): Promise<string | undefined>;
  close?(): Promise<void>;
}

/** Long enough to outlive any deferral (6 h) with room for the last replay. */
export const ACTION_INTENT_TTL_MS = 7 * 3_600_000;

const SAME_SETTING: Record<string, string> = {
  'group.lockMessages': 'messages', 'group.unlockMessages': 'messages',
  'group.lockInfo': 'info', 'group.unlockInfo': 'info',
  'group.setPicture': 'picture', 'group.deletePicture': 'picture',
  'group.setSubject': 'subject', 'group.setDescription': 'description', 'group.setMemberTag': 'own-tag',
  'group.setAddMembersAdminsOnly': 'add-members', 'group.setDisappearingMessages': 'disappearing',
  'group.setHistoryShareMode': 'history-share', 'group.setInviteLinkAdminsOnly': 'invite-link',
  'group.setMembershipApprovalMode': 'approval', 'group.setReportToAdminMode': 'report-to-admin'
};
const MEMBERSHIP = new Set(['group.addParticipant', 'group.removeParticipant', 'group.approveMembershipRequest', 'group.rejectMembershipRequest']);
const ADMIN = new Set(['group.promoteParticipant', 'group.demoteParticipant']);

/** What an action sets, so a later action on the same thing supersedes it; undefined: nothing to supersede (sends). */
export function actionIntentTarget(action: PluginAction, accountId: string): string | undefined {
  const a = action as { type: string; groupWid?: string; userWid?: string; communityWid?: string; messageId?: string; wid?: string };
  const setting = SAME_SETTING[a.type];
  if (setting && a.groupWid) return `group:${a.groupWid}:${setting}`;
  if (MEMBERSHIP.has(a.type) && a.groupWid && a.userWid) return `group:${a.groupWid}:member:${a.userWid}`;
  if (ADMIN.has(a.type) && a.groupWid && a.userWid) return `group:${a.groupWid}:admin:${a.userWid}`;
  if (a.type.startsWith('community.') && a.communityWid) return `community:${a.communityWid}:${a.type}`;
  if ((a.type === 'message.pin' || a.type === 'message.unpin') && a.messageId) return `message:${a.messageId}:pin`;
  if (a.type === 'message.delete' && a.messageId) return `message:${a.messageId}:delete`;
  if (a.type === 'contact.saveToAddressBook' && a.wid) return `contact:${accountId}:${a.wid}`;
  return undefined;
}

export class MemoryActionIntents implements ActionIntents {
  private readonly intents = new Map<string, { token: string; until: number }>();
  constructor(private readonly now: () => number = Date.now) {}
  async mark(target: string, token: string): Promise<void> {
    this.intents.set(target, { token, until: this.now() + ACTION_INTENT_TTL_MS });
  }
  async latest(target: string): Promise<string | undefined> {
    const entry = this.intents.get(target);
    return entry && entry.until > this.now() ? entry.token : undefined;
  }
}

export function createRedisActionIntents(redisUrl: string): ActionIntents {
  const redis = new Redis(redisUrl, {
    autoResendUnfulfilledCommands: false, commandTimeout: 2_000, connectTimeout: 2_000, lazyConnect: true,
    maxRetriesPerRequest: 0, socketTimeout: 2_000
  });
  redis.on('error', () => undefined);
  const key = (target: string) => `wabp:action-intent:v1:${createHash('sha256').update(target).digest('hex').slice(0, 40)}`;
  return {
    async mark(target, token) { await redis.set(key(target), token, 'PX', ACTION_INTENT_TTL_MS); },
    async latest(target) { return (await redis.get(key(target))) ?? undefined; },
    async close() {
      if (redis.status === 'end') return;
      if (redis.status === 'wait') { redis.disconnect(); return; }
      try { await redis.quit(); } catch { redis.disconnect(); }
    }
  };
}
