/**
 * Estimates for one idempotent scheduled step. A transferable step must be safe to run
 * on another serving bot of this unit, with its own sender, profile and permissions.
 * This never delegates an active conversation or grants plugin capabilities.
 */
export interface CrewJobAssistance {
  transferable: boolean;
  calls?: number | undefined;
  deadline?: string | undefined;
}

export interface PluginJobInput {
  assistance?: CrewJobAssistance | undefined;
  jobName: string;
  /** User-visible continuation work may retain interactive queue priority after a delay. */
  executionClass?: 'interactive' | 'maintenance' | undefined;
  profileId?: string | undefined;
  unitId?: string | undefined;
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
