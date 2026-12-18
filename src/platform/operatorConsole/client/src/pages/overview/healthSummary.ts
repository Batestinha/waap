import type { OperatorConsoleOverviewRuntime, OperatorConsoleOverviewState, RuntimeContextBot } from '../../types';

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
export function attentionHealth(data: OperatorConsoleOverviewState | null | undefined, failed: boolean,
  bots: ReadonlyArray<Pick<RuntimeContextBot, 'runtimeBindingId' | 'running' | 'label'>> = []) {
  if (failed) return 'Health unavailable';
  if (!data) return 'Checking health';
  if (data.runtimes.some(needsAttention)) return healthMessage(data);
  // A partial response must not clear a known bot from Attention.
  const reported = new Set(data.runtimes.map(runtime => runtime.runtimeBindingId));
  const missing = bots.filter(bot => !reported.has(bot.runtimeBindingId));
  if (missing.length === 1 && missing[0]) {
    const bot = missing[0];
    return [bot.label, !bot.running && 'Stopped', 'Health unavailable'].filter(Boolean).join(' · ');
  }
  if (missing.length) return `Health unavailable for ${missing.length} bots`;
  if (data.summary && data.summary.totalRuntimes !== data.runtimes.length) return 'Incomplete bot status';
  return data.overallStatus === 'ok' ? '' : healthMessage(data);
}

// A partial result cannot justify an all-connected count.
export function connectionSummary(data: OperatorConsoleOverviewState) {
  const reported = data.runtimes.length;
  const total = data.summary.totalRuntimes;
  const incomplete = reported !== total;
  const running = data.runtimes.filter(bot => bot.running).length;
  const ready = data.runtimes.filter(bot => bot.running && bot.whatsappReady && !bot.relinkRequired).length;
  return {
    incomplete,
    warning: incomplete || ready !== total,
    text: incomplete ? `Incomplete status · ${reported} reported · ${running} running`
      : `${ready} of ${total} connected · ${running} running`
  };
}
