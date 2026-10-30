import type { PluginCancellationResult } from '../../../packages/plugin-sdk/src/cancellations';

/** A failed cancellation is still an answer, never evidence that no work exists. */
export function pluginCancellationSummary(results: readonly PluginCancellationResult[]) {
  return {
    cancelledCount: results.filter(result => result.cancelled).length,
    texts: results.flatMap(result => result.text?.trim() ? [result.text] : []),
    needsFailureMessage: results.some(result => !result.cancelled && !result.text?.trim())
  };
}
