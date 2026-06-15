import type { PluginDataStore } from '../../../platform/pluginRuntime/manager/pluginDataStore';
import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';
import type { CaptchaChallenge } from './captcha';

export async function setPendingRules(dataStore: PluginDataStore, scopeId: string, userWid: string): Promise<void> {
  await dataStore.set(`pending-rules:${scopeId}:${userWid}`, { userWid, createdAt: new Date().toISOString() });
}

export async function hasPendingRules(dataStore: PluginDataStore, scopeId: string, userWid: string): Promise<boolean> {
  return Boolean(await dataStore.get(`pending-rules:${scopeId}:${userWid}`));
}

export async function clearPendingRules(dataStore: PluginDataStore, scopeId: string, userWid: string): Promise<void> {
  await dataStore.delete(`pending-rules:${scopeId}:${userWid}`);
}

export async function setCaptcha(
  ephemeralStore: PluginEphemeralStore,
  scopeId: string,
  userWid: string,
  challenge: CaptchaChallenge,
  ttlSeconds: number
): Promise<void> {
  await ephemeralStore.set(captchaKey(scopeId, userWid), challenge, ttlSeconds);
}

export async function getCaptcha(
  ephemeralStore: PluginEphemeralStore,
  scopeId: string,
  userWid: string
): Promise<CaptchaChallenge | undefined> {
  return ephemeralStore.get<CaptchaChallenge>(captchaKey(scopeId, userWid));
}

export async function clearCaptcha(ephemeralStore: PluginEphemeralStore, scopeId: string, userWid: string): Promise<void> {
  await ephemeralStore.delete(captchaKey(scopeId, userWid));
}

export async function setProbation(dataStore: PluginDataStore, scopeId: string, userWid: string, expiresAt: Date): Promise<void> {
  await dataStore.set(`probation:${scopeId}:${userWid}`, { userWid, expiresAt: expiresAt.toISOString() });
}

export async function clearProbation(dataStore: PluginDataStore, scopeId: string, userWid: string): Promise<void> {
  await dataStore.delete(`probation:${scopeId}:${userWid}`);
}

function captchaKey(scopeId: string, userWid: string): string {
  return `pending-captcha:${scopeId}:${userWid}`;
}
