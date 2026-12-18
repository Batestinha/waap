import type { OperatorConsoleOverviewRuntime, OperatorConsoleOverviewState } from '../../types';

export function needsAttention(runtime: OperatorConsoleOverviewRuntime) {
  return !runtime.running || runtime.relinkRequired || runtime.whatsappReady === false ||
    !runtime.bridgeActionsAvailable || Boolean(runtime.lastError);
}

export function healthMessage(data: OperatorConsoleOverviewState) {
  const problems = data.runtimes.filter(needsAttention);
  const count = problems.length;
  const bot = problems[0];
  if (count === 1 && bot && (!bot.running || !bot.bridgeActionsAvailable)) {
    return [bot.whatsAppAccountLabel || bot.label, !bot.running && 'Stopped',
      !bot.bridgeActionsAvailable && 'Bot service unreachable'].filter(Boolean).join(' · ');
  }
  return count ? count + (count === 1 ? ' bot needs attention' : ' bots need attention') : overallLabel(data.overallStatus);
}

function overallLabel(status: OperatorConsoleOverviewState['overallStatus']): string {
  return status === 'ok' ? 'Everything is working' : status === 'critical' ? 'Something is down' : status === 'warning' ? 'Something needs attention' : 'Checking';
}

/** An empty message means the notification empty state is safe to show. */
export function attentionHealth(data: OperatorConsoleOverviewState | null | undefined, failed: boolean) {
  if (failed) return 'Health unavailable';
  if (!data) return 'Checking health';
  return data.overallStatus === 'ok' && !data.runtimes.some(needsAttention) ? '' : healthMessage(data);
}
