import type { PluginDataStore } from '../../../platform/pluginRuntime/manager/pluginDataStore';
import type { Recurrence, Weekday } from './timeParser';

export type ScheduleKind = 'announcement' | 'group-lock' | 'quiet-hours';

export interface ScheduleRecord {
  id: string;
  scopeId: string;
  groupWid: string;
  kind: ScheduleKind;
  enabled: boolean;
  recurrence: Recurrence;
  nextRunAt: string;
  dayOfWeek?: Weekday | undefined;
  timeOfDay?: string | undefined;
  message?: string | undefined;
  durationSeconds?: number | undefined;
  reason?: string | undefined;
  createdAt: string;
  updatedAt: string;
}

const indexKey = (scopeId: string) => `schedule-index:${scopeId}`;
const scheduleKey = (scopeId: string, scheduleId: string) => `schedule:${scopeId}:${scheduleId}`;

export async function listScheduleIds(dataStore: PluginDataStore, scopeId: string): Promise<string[]> {
  return await dataStore.get<string[]>(indexKey(scopeId)) ?? [];
}

export async function listSchedules(dataStore: PluginDataStore, scopeId: string): Promise<ScheduleRecord[]> {
  const records = await Promise.all(
    (await listScheduleIds(dataStore, scopeId)).map((id) => dataStore.get<ScheduleRecord>(scheduleKey(scopeId, id)))
  );
  return records
    .filter((record): record is ScheduleRecord => Boolean(record))
    .sort((left, right) => left.nextRunAt.localeCompare(right.nextRunAt));
}

export async function getSchedule(dataStore: PluginDataStore, scopeId: string, scheduleId: string): Promise<ScheduleRecord | undefined> {
  return dataStore.get<ScheduleRecord>(scheduleKey(scopeId, scheduleId));
}

export async function saveSchedule(dataStore: PluginDataStore, record: ScheduleRecord): Promise<void> {
  await dataStore.set(scheduleKey(record.scopeId, record.id), record);
  const ids = new Set(await listScheduleIds(dataStore, record.scopeId));
  ids.add(record.id);
  await dataStore.set(indexKey(record.scopeId), [...ids].sort());
}

export async function removeSchedule(dataStore: PluginDataStore, scopeId: string, scheduleId: string): Promise<boolean> {
  const deleted = await dataStore.delete(scheduleKey(scopeId, scheduleId));
  const ids = (await listScheduleIds(dataStore, scopeId)).filter((id) => id !== scheduleId);
  await dataStore.set(indexKey(scopeId), ids);
  return deleted > 0;
}

export async function updateSchedule(
  dataStore: PluginDataStore,
  scopeId: string,
  scheduleId: string,
  patch: Partial<ScheduleRecord>
): Promise<ScheduleRecord | undefined> {
  const existing = await getSchedule(dataStore, scopeId, scheduleId);
  if (!existing) {
    return undefined;
  }
  const next = {
    ...existing,
    ...patch,
    updatedAt: new Date().toISOString()
  };
  await saveSchedule(dataStore, next);
  return next;
}
