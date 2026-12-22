import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { PluginStoreRuntimeActivationConsumer, PluginStoreRuntimeActivationSummary } from '../../types';
import { PluginRuntimeActivationPanel } from './PluginsPage';

function consumer(overrides: Partial<PluginStoreRuntimeActivationConsumer>): PluginStoreRuntimeActivationConsumer {
  return {
    consumerKey: 'account-runtime:binding-a', consumerKind: 'ACCOUNT_RUNTIME', label: 'Account runtime binding-a',
    runtimeBindingId: 'binding-a', whatsAppAccountId: 'account-a', state: 'ACTIVE', loadedRevision: 7, targetRevision: 7,
    lastError: null, running: true, heartbeatAt: '2026-11-30T09:00:00.000Z', pending: false, ...overrides
  };
}

function summary(consumers: PluginStoreRuntimeActivationConsumer[]): PluginStoreRuntimeActivationSummary {
  return {
    desiredRevision: 7, reason: 'plugin.update', requestedAt: null, activateAfter: null,
    pending: consumers.some((entry) => entry.pending), failed: false, consumers
  };
}

describe('plugin runtime activation panel', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('shows a stopped runtime as not running instead of active, and says when it loads the revision', () => {
    const html = renderToStaticMarkup(<PluginRuntimeActivationPanel summary={summary([
      consumer({}),
      consumer({ consumerKey: 'account-runtime:binding-b', label: 'Account runtime binding-b', loadedRevision: 6, targetRevision: 6, running: false })
    ])} />);
    expect(html).toContain('NOT RUNNING');
    expect(html).toContain('loads revision 7 when it starts');
    expect(html).toContain('Plugin runtimes are up to date.');
    expect(html).toContain('Runtimes that are not running load it when they start.');
    expect(html).not.toContain('waiting for revision');
  });

  it('does not call runtimes up to date when none is running', () => {
    const html = renderToStaticMarkup(<PluginRuntimeActivationPanel summary={summary([
      consumer({ loadedRevision: 6, targetRevision: 6, running: false })
    ])} />);
    expect(html).toContain('No plugin runtime is running.');
    expect(html).not.toContain('Plugin runtimes are up to date.');
  });

  it('shows the serving revision and reason when a replacement fails', () => {
    const failed = { ...summary([consumer({ liveReload: true, pending: true, loadedRevision: 6,
      lastError: 'Waiting for open runs' })]), failed: true };
    const html = renderToStaticMarkup(<PluginRuntimeActivationPanel summary={failed} />);
    expect(html).toContain('Loaded revision 6');
    expect(html).toContain('waiting for revision 7');
    expect(html).toContain('Waiting for open runs');
    expect(html).not.toContain('up to date');
  });

  it('keeps showing a running runtime that waits for the desired revision', () => {
    const html = renderToStaticMarkup(<PluginRuntimeActivationPanel summary={summary([
      consumer({ loadedRevision: 6, targetRevision: 6, pending: true })
    ])} />);
    expect(html).toContain('Plugin changes are being applied.');
    expect(html).toContain('waiting for revision 7');
    expect(html).not.toContain('NOT RUNNING');
  });
});
