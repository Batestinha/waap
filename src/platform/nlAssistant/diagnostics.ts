import { performance } from 'node:perf_hooks';
import { logger } from '../logging/logger';

/** Safe diagnostics: provider error bodies can contain prompts or secrets. */
export function assistantErrorDetails(error: unknown): { name: string; message: string; httpStatus?: number } {
  const message = error instanceof Error ? error.message : '';
  const status = /assistant request failed with (\d{3})\b/.exec(message);
  return {
    name: error instanceof Error && /^[\w.-]{1,80}$/.test(error.name) ? error.name : 'Error',
    message: message === 'Assistant model turn timed out' ? message
      : status ? `Assistant provider returned HTTP ${status[1]}` : 'Assistant operation failed',
    ...(status ? { httpStatus: Number(status[1]) } : {})
  };
}

export function assistantProviderRequestId(value: string | null | undefined): string | undefined {
  return value && /^[a-zA-Z0-9_.:-]{1,200}$/.test(value) ? value : undefined;
}

export async function measureAssistantStage<T>(
  stage: 'plugin' | 'delivery',
  fields: { workflowId?: string | undefined; operation?: string | undefined },
  run: () => Promise<T>
): Promise<T> {
  const started = performance.now();
  try {
    return await run();
  } finally {
    logger.info({ ...fields, stage, durationMs: Math.round(performance.now() - started) },
      'Assistant stage finished');
  }
}
