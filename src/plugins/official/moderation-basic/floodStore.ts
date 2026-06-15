import type { PluginEphemeralStore } from '../../../platform/pluginRuntime/runtime/pluginEphemeralStore';

export async function countMessageInWindow(input: {
  ephemeralStore: PluginEphemeralStore;
  scopeId: string;
  userWid: string;
  windowSeconds: number;
  now?: Date | undefined;
}): Promise<number> {
  const now = input.now ?? new Date();
  const bucket = Math.floor(now.getTime() / (input.windowSeconds * 1000));
  return input.ephemeralStore.increment(`flood:${input.scopeId}:${input.userWid}:${bucket}`, input.windowSeconds + 5);
}

export async function countJoinInWindow(input: {
  ephemeralStore: PluginEphemeralStore;
  scopeId: string;
  windowSeconds: number;
  now?: Date | undefined;
}): Promise<number> {
  const now = input.now ?? new Date();
  const bucket = Math.floor(now.getTime() / (input.windowSeconds * 1000));
  return input.ephemeralStore.increment(`raid:${input.scopeId}:${bucket}`, input.windowSeconds + 5);
}
