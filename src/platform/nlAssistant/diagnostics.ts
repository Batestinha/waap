import { performance } from 'node:perf_hooks';
import { logger } from '../logging/logger';

// Lives with loggableError so the logger can use it without importing this module, which imports the logger.
export { assistantErrorDetails } from '../logging/errorDetails';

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
