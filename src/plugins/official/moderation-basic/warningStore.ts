import type { PluginDataStore } from '../../../platform/pluginRuntime/manager/pluginDataStore';
import { makeId } from '../shared';

export interface ModerationWarning {
  id: string;
  createdAt: string;
  expiresAt: string;
  reason: string;
  source: 'manual' | 'link' | 'phrase' | 'flood' | 'media';
  messageId?: string | undefined;
}

export async function listWarnings(
  dataStore: PluginDataStore,
  scopeId: string,
  userWid: string,
  now = new Date()
): Promise<ModerationWarning[]> {
  const warnings = await dataStore.get<ModerationWarning[]>(warningKey(scopeId, userWid)) ?? [];
  const active = warnings.filter((warning) => new Date(warning.expiresAt).getTime() > now.getTime());
  if (active.length !== warnings.length) {
    await dataStore.set(warningKey(scopeId, userWid), active);
  }
  return active;
}

export async function addWarning(input: {
  dataStore: PluginDataStore;
  scopeId: string;
  userWid: string;
  reason: string;
  source: ModerationWarning['source'];
  messageId?: string | undefined;
  ttlDays: number;
  now?: Date | undefined;
}): Promise<ModerationWarning[]> {
  const now = input.now ?? new Date();
  const warnings = await listWarnings(input.dataStore, input.scopeId, input.userWid, now);
  warnings.push({
    id: makeId('warn'),
    createdAt: now.toISOString(),
    expiresAt: new Date(now.getTime() + input.ttlDays * 86_400_000).toISOString(),
    reason: input.reason,
    source: input.source,
    ...(input.messageId ? { messageId: input.messageId } : {})
  });
  await input.dataStore.set(warningKey(input.scopeId, input.userWid), warnings);
  return warnings;
}

export async function pardonWarning(
  dataStore: PluginDataStore,
  scopeId: string,
  userWid: string,
  warningId?: string | undefined
): Promise<number> {
  const warnings = await listWarnings(dataStore, scopeId, userWid);
  const next = warningId ? warnings.filter((warning) => warning.id !== warningId) : [];
  await dataStore.set(warningKey(scopeId, userWid), next);
  return warnings.length - next.length;
}

export async function pruneExpiredWarnings(dataStore: PluginDataStore, scopeId: string, userWid: string): Promise<number> {
  const before = await dataStore.get<ModerationWarning[]>(warningKey(scopeId, userWid)) ?? [];
  const after = await listWarnings(dataStore, scopeId, userWid);
  return before.length - after.length;
}

function warningKey(scopeId: string, userWid: string): string {
  return `warnings:${scopeId}:${userWid}`;
}
