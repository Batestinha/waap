import * as React from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterAll, beforeAll, describe, expect, it, vi } from 'vitest';
import type { WhatsAppSessionLinkState, WhatsAppSessionProviderLinkState } from '../../types';
import type { WhatsAppAccountGroup } from './accountModel';
import { connectionForSession, WhatsAppConnectionPanel } from './WhatsAppAccountsPage';

function account(overrides: Partial<WhatsAppAccountGroup> = {}): WhatsAppAccountGroup {
  return {
    id: 'account-a', displayLabel: 'Bot A', whatsAppAccountId: 'account-a', whatsAppAccountDisplayName: 'Bot A',
    whatsAppAccountWid: null, whatsAppAccountPhoneNumber: '351999000101', whatsAppAccountFormattedPhoneNumber: '+351 999 000 101',
    providerLinks: [], whatsAppSessionId: 'session-a', whatsAppSessionDisplayName: 'Bot A', wid: null, state: 'UNLINKED',
    lastReadyAt: null, sessionCount: 1, runtimeCount: 1, runningRuntimes: 0, enabledRuntimes: 1, sessions: [], runtimes: [],
    ...overrides
  };
}

function session(overrides: Partial<WhatsAppSessionLinkState['session']> = {}): WhatsAppSessionLinkState {
  return {
    session: {
      whatsAppSessionId: 'session-a', displayName: 'Bot A', wid: null, state: 'UNLINKED', active: false,
      qrCode: null, pairingCode: null, createdAt: '2026-12-09T10:00:00.000Z', lastQrAt: null, readyAt: null,
      disconnectedAt: null, lastError: null, logs: '', ...overrides
    }
  };
}

function connection(overrides: Partial<WhatsAppSessionProviderLinkState> = {}): WhatsAppSessionProviderLinkState {
  return {
    providerId: 'whatsmeow', status: 'unlinked', linked: false, active: false, canLink: true,
    canRequestPairingCode: true, canUnlink: false, message: 'The WhatsApp connection is not linked.', ...overrides
  };
}

/** A provider entry an older server or an old Baileys link row could still put in a link state. */
const oldBaileys = { ...connection({ providerId: 'baileys', status: 'linked', linked: true, canUnlink: true, userWid: '351999000101@c.us' }) };

function render(input: { account?: WhatsAppAccountGroup; session?: WhatsAppSessionLinkState; provider?: WhatsAppSessionProviderLinkState }): string {
  const linkState = input.session ?? session();
  return renderToStaticMarkup(<WhatsAppConnectionPanel
    account={input.account ?? account()}
    session={linkState}
    provider={input.provider ?? connectionForSession(linkState.session)}
    accountPhoneNumber="351999000101"
    stale={false}
    canCancel={Boolean(linkState.session.active)}
    runtimeRecoveryAction={null}
    onCancelLinking={async () => undefined}
    onRefresh={() => undefined}
    onRuntimeRecovery={async () => undefined}
    onStartLink={async () => undefined}
    onUnlink={() => undefined}
    onRequestPairingCode={async () => undefined}
  />);
}

function expectOneConnectionOnly(html: string): void {
  expect(html).toContain('WhatsApp connection');
  expect(html).not.toMatch(/baileys/i);
  expect(html).not.toMatch(/extra connection|secondary|feature provider|main connection|connection method/i);
}

describe('the account WhatsApp connection', () => {
  beforeAll(() => vi.stubGlobal('React', React));
  afterAll(() => vi.unstubAllGlobals());

  it('reads only the whatsmeow connection from a link state, never an old Baileys entry', () => {
    const listed = connection({ status: 'linked', linked: true, canUnlink: true, userWid: '351999000101@c.us' });
    expect(connectionForSession(session({ providers: [oldBaileys, listed] }).session)).toBe(listed);

    const onlyBaileys = connectionForSession(session({ providers: [oldBaileys] }).session);
    expect(onlyBaileys.providerId).toBe('whatsmeow');
    expect(onlyBaileys.linked).toBe(false);
    expect(onlyBaileys.status).toBe('unlinked');

    const fromWid = connectionForSession(session({ wid: '351999000101@c.us' }).session);
    expect(fromWid).toMatchObject({ providerId: 'whatsmeow', status: 'linked', linked: true, canUnlink: true, userWid: '351999000101@c.us' });
  });

  it('offers to link an unlinked account, even when an old Baileys link says it is linked', () => {
    const html = render({ session: session({ providers: [oldBaileys] }) });

    expectOneConnectionOnly(html);
    expect(html).toContain('Start linking');
    expect(html).toContain('Unlinked</span>');
    expect(html).not.toContain('>Unlink<');
  });

  it('shows a linked connection with its status and an Unlink button', () => {
    const linked = connection({ status: 'linked', linked: true, canLink: false, canUnlink: true, userWid: '351999000101@c.us' });
    const html = render({
      account: account({ wid: '351999000101@c.us', whatsAppAccountWid: '351999000101@c.us', state: 'READY', runningRuntimes: 1 }),
      session: session({ wid: '351999000101@c.us', state: 'READY', readyAt: '2026-12-09T10:05:00.000Z', providers: [oldBaileys, linked] })
    });

    expectOneConnectionOnly(html);
    expect(html).toContain('Linked and connected to WhatsApp.');
    expect(html).toContain('>Unlink<');
    expect(html).not.toContain('Start linking');
  });

  it('shows a QR code and pairing code of the connection while linking, and drops a code another provider left', () => {
    const linking = connection({ status: 'linking', active: true, canLink: false });
    const html = render({
      session: session({
        active: true, state: 'LINKING', providers: [linking],
        pairingCode: { code: 'BAIL-EYS1', providerId: 'baileys', receivedAt: '2026-12-09T10:01:00.000Z' }
      })
    });

    expectOneConnectionOnly(html);
    expect(html).toContain('Linking now');
    expect(html).toContain('Link the primary device');
    expect(html).toContain('Waiting for WhatsApp to send a QR code');
    expect(html).not.toContain('BAIL-EYS1');

    const own = render({
      session: session({
        active: true, state: 'LINKING', providers: [linking],
        pairingCode: { code: 'WMEW-0001', providerId: 'whatsmeow', receivedAt: '2026-12-09T10:01:00.000Z' }
      })
    });
    expect(own).toContain('WMEW-0001');
  });

  it('asks to link the primary device again when WhatsApp logged the connection out', () => {
    const html = render({
      account: account({ wid: '351999000101@c.us', whatsAppAccountWid: '351999000101@c.us', state: 'DISCONNECTED', loggedOut: true }),
      session: session({ providers: [connection({ status: 'logged_out', canLink: true, message: 'WhatsApp logged this linked device out.' })] })
    });

    expectOneConnectionOnly(html);
    expect(html).toContain('WhatsApp logged this linked device out.');
    expect(html).toContain('Link the primary device again');
  });
});
