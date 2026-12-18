import { describe, expect, it } from 'vitest';
import type { OperatorConsoleOverviewState } from '../src/platform/operatorConsole/client/src/types';
import { attentionHealth, connectionSummary } from '../src/platform/operatorConsole/client/src/pages/overview/healthSummary';

const bot = { label: 'Test Bot', running: true, bridgeActionsAvailable: true, whatsappReady: true };
function overview(...runtimes: Array<Partial<typeof bot> & { lastError?: string }>) {
  return { overallStatus: 'ok', runtimes: runtimes.map(row => ({ ...bot, ...row })) } as OperatorConsoleOverviewState;
}

describe('Attention health summary', () => {
  it('only clears after a successful health check', () => {
    expect(attentionHealth(undefined, false)).toBe('Checking health');
    expect(attentionHealth(overview({}), true)).toBe('Health unavailable');
    expect(attentionHealth(overview({}), false)).toBe('');
    expect(attentionHealth({ ...overview({}), overallStatus: 'critical' }, false)).toBe('Something is down');
  });

  it('does not clear a stopped bot omitted from the latest overview', () => {
    const bots = [{ label: 'Test Bot', running: false, runtimeBindingId: 'missing' }];
    expect(attentionHealth(overview({}), false, bots)).toBe('Test Bot · Stopped · Health unavailable');
    expect(attentionHealth(overview(), false, [...bots, { ...bots[0]!, runtimeBindingId: 'other' }])).toBe('Health unavailable for 2 bots');
  });

  it('reports a stopped bot once even when the overview says ok', () => {
    const data = overview({ running: false, bridgeActionsAvailable: false, lastError: 'https://internal.invalid' });
    expect(attentionHealth(data, false)).toBe('Test Bot · Stopped · Bot service unreachable');
  });

  it('reports unreachable services and other problems without exposing diagnostics', () => {
    expect(attentionHealth(overview({ bridgeActionsAvailable: false }), false)).toContain('Bot service unreachable');
    expect(attentionHealth(overview({ lastError: 'Private details' }, { whatsappReady: false }), false)).toBe('2 bots need attention');
  });
});

it('does not present missing or stopped runtimes as connected when totals are stale', () => {
  const data = overview({ running: false });
  data.summary = { ...data.summary, totalRuntimes: 2, runningRuntimes: 2, whatsappReadyRuntimes: 2 };
  expect(connectionSummary(data)).toEqual({ incomplete: true, warning: true, text: 'Incomplete status · 1 reported · 0 running' });
  data.summary.totalRuntimes = 1;
  expect(connectionSummary(data).text).toBe('0 of 1 connected · 0 running');
  expect(attentionHealth({ ...data, runtimes: [] }, false)).toBe('Incomplete bot status');
});
