export interface PluginJobInput {
  jobName: string;
  /** User-visible continuation work may retain interactive queue priority after a delay. */
  executionClass?: 'interactive' | 'maintenance' | undefined;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  payload: unknown;
  runAt?: Date | undefined;
  delayMs?: number | undefined;
  dedupeKey?: string | undefined;
  replaceRetainedTerminalJob?: boolean | undefined;
}

export interface PluginJobContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  pluginId?: string | undefined;
  enqueuePluginJob?: ((input: PluginJobInput) => Promise<void>) | undefined;
}

/** The host binds the queue operation to this plugin; it owns retries and persistence. */
export async function enqueuePluginJob(context: PluginJobContext, input: PluginJobInput & { pluginId: string }): Promise<void> {
  if (context.pluginId !== input.pluginId || !context.enqueuePluginJob) {
    throw new Error('Plugin job scheduling requires a matching host-bound plugin context.');
  }
  const { pluginId: _pluginId, ...ownedInput } = input;
  await context.enqueuePluginJob(ownedInput);
}
