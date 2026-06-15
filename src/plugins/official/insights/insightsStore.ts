import { createHash } from 'node:crypto';
import type { PluginDataStore } from '../../../platform/pluginRuntime/manager/pluginDataStore';
import type { PluginParticipantChangeEvent } from '../../../platform/pluginRuntime/types';

export interface DailyInsights {
  scopeId: string;
  date: string;
  messageCount: number;
  commandLikeCount: number;
  linkMessageCount: number;
  linkCount: number;
  mediaCount: number;
  forwardedCount: number;
  participantEvents: Record<string, number>;
  updatedAt: string;
}

export interface UserDailyActivity {
  scopeId: string;
  date: string;
  userKey: string;
  messageCount: number;
  commandLikeCount: number;
  linkMessageCount: number;
  mediaCount: number;
  updatedAt: string;
}

const dayKey = (scopeId: string, date: string) => `day:${scopeId}:${date}`;
const userDayKey = (scopeId: string, date: string, userKey: string) => `user-day:${scopeId}:${date}:${userKey}`;

export function dateKey(date = new Date()): string {
  return date.toISOString().slice(0, 10);
}

export function previousDateKeys(days: number, now = new Date()): string[] {
  return Array.from({ length: days }, (_, index) => {
    const date = new Date(now);
    date.setUTCDate(date.getUTCDate() - index);
    return dateKey(date);
  });
}

export function userActivityKey(userWid: string, hashUserIds: boolean): string {
  if (!hashUserIds) {
    return userWid;
  }
  return createHash('sha256').update(`official.insights:${userWid}`).digest('hex').slice(0, 16);
}

export async function incrementMessageInsights(input: {
  dataStore: PluginDataStore;
  scopeId: string;
  actorWid: string;
  hashUserIds: boolean;
  perUserActivity: boolean;
  isCommandLike: boolean;
  linkCount: number;
  hasMedia: boolean;
  isForwarded: boolean;
  now?: Date | undefined;
}): Promise<void> {
  const date = dateKey(input.now ?? new Date());
  const daily = await getDailyInsights(input.dataStore, input.scopeId, date);
  const nextDaily: DailyInsights = {
    ...daily,
    messageCount: daily.messageCount + 1,
    commandLikeCount: daily.commandLikeCount + (input.isCommandLike ? 1 : 0),
    linkMessageCount: daily.linkMessageCount + (input.linkCount > 0 ? 1 : 0),
    linkCount: daily.linkCount + input.linkCount,
    mediaCount: daily.mediaCount + (input.hasMedia ? 1 : 0),
    forwardedCount: daily.forwardedCount + (input.isForwarded ? 1 : 0),
    updatedAt: new Date().toISOString()
  };
  await input.dataStore.set(dayKey(input.scopeId, date), nextDaily);

  if (!input.perUserActivity) {
    return;
  }
  const userKey = userActivityKey(input.actorWid, input.hashUserIds);
  const currentUser = await input.dataStore.get<UserDailyActivity>(userDayKey(input.scopeId, date, userKey)) ?? {
    scopeId: input.scopeId,
    date,
    userKey,
    messageCount: 0,
    commandLikeCount: 0,
    linkMessageCount: 0,
    mediaCount: 0,
    updatedAt: new Date().toISOString()
  };
  await input.dataStore.set(userDayKey(input.scopeId, date, userKey), {
    ...currentUser,
    messageCount: currentUser.messageCount + 1,
    commandLikeCount: currentUser.commandLikeCount + (input.isCommandLike ? 1 : 0),
    linkMessageCount: currentUser.linkMessageCount + (input.linkCount > 0 ? 1 : 0),
    mediaCount: currentUser.mediaCount + (input.hasMedia ? 1 : 0),
    updatedAt: new Date().toISOString()
  });
}

export async function incrementParticipantInsights(input: {
  dataStore: PluginDataStore;
  scopeId: string;
  action: PluginParticipantChangeEvent['action'];
  now?: Date | undefined;
}): Promise<void> {
  const date = dateKey(input.now ?? new Date());
  const daily = await getDailyInsights(input.dataStore, input.scopeId, date);
  await input.dataStore.set(dayKey(input.scopeId, date), {
    ...daily,
    participantEvents: {
      ...daily.participantEvents,
      [input.action]: (daily.participantEvents[input.action] ?? 0) + 1
    },
    updatedAt: new Date().toISOString()
  });
}

export async function getDailyInsights(dataStore: PluginDataStore, scopeId: string, date: string): Promise<DailyInsights> {
  return await dataStore.get<DailyInsights>(dayKey(scopeId, date)) ?? {
    scopeId,
    date,
    messageCount: 0,
    commandLikeCount: 0,
    linkMessageCount: 0,
    linkCount: 0,
    mediaCount: 0,
    forwardedCount: 0,
    participantEvents: {},
    updatedAt: new Date().toISOString()
  };
}

export async function getDailyInsightsRange(dataStore: PluginDataStore, scopeId: string, dates: string[]): Promise<DailyInsights[]> {
  return Promise.all(dates.map((date) => getDailyInsights(dataStore, scopeId, date)));
}

export function sumDailyInsights(records: DailyInsights[]): DailyInsights {
  const base: DailyInsights = {
    scopeId: records[0]?.scopeId ?? '',
    date: records.length === 1 ? records[0]?.date ?? '' : `${records.at(-1)?.date ?? ''}..${records[0]?.date ?? ''}`,
    messageCount: 0,
    commandLikeCount: 0,
    linkMessageCount: 0,
    linkCount: 0,
    mediaCount: 0,
    forwardedCount: 0,
    participantEvents: {},
    updatedAt: new Date().toISOString()
  };
  for (const record of records) {
    base.messageCount += record.messageCount;
    base.commandLikeCount += record.commandLikeCount;
    base.linkMessageCount += record.linkMessageCount;
    base.linkCount += record.linkCount;
    base.mediaCount += record.mediaCount;
    base.forwardedCount += record.forwardedCount;
    for (const [action, count] of Object.entries(record.participantEvents)) {
      base.participantEvents[action] = (base.participantEvents[action] ?? 0) + count;
    }
  }
  return base;
}
