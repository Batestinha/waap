import { describe, expect, it } from 'vitest';
import { whatsAppSessionLoggedOutReason } from '../src/platform/operatorConsole/whatsappLoggedOut';
import {
  accountConnectionLabel,
  accountReadiness,
  whatsAppAccountGroups
} from '../src/platform/operatorConsole/client/src/pages/sessions/accountModel';
import type { AccountRuntimeState, WhatsAppAccountSummary } from '../src/platform/operatorConsole/client/src/types';

describe('a WhatsApp device that was logged out', () => {
  it('recognizes whatsmeow logout reasons only while the session has not connected again', () => {
    for (const reason of ['401: logged out from another device', '403: primary device was logged out', '406: logged out for unknown reason']) {
      expect(whatsAppSessionLoggedOutReason({ state: 'DISCONNECTED', lastError: reason })).toBe(reason);
    }
    expect(whatsAppSessionLoggedOutReason({ state: 'READY', lastError: '401: logged out from another device' })).toBeNull();
    expect(whatsAppSessionLoggedOutReason({ state: 'DISCONNECTED', lastError: '402: account temporarily banned' })).toBeNull();
    expect(whatsAppSessionLoggedOutReason({ state: 'DISCONNECTED', lastError: 'Connection closed' })).toBeNull();
    expect(whatsAppSessionLoggedOutReason({ state: 'DISCONNECTED', lastError: null })).toBeNull();
  });

  it('is not shown as Linked in the account rail', () => {
    expect(accountConnectionLabel({ activeLink: false, needsLink: false, loggedOut: true, connected: false })).toBe('Logged out');
    expect(accountConnectionLabel({ activeLink: false, needsLink: false, loggedOut: false, connected: false })).toBe('Linked');
    expect(accountConnectionLabel({ activeLink: true, needsLink: true, loggedOut: true, connected: false })).toBe('Linking');
  });

  it('tells the operator to link the primary device again rather than restart the bot', () => {
    const rows = [{ whatsAppAccountId: 'mag', displayName: 'Marcelo', wid: '351999000101@c.us', sessionIds: ['wa-mag'], providerLinks: [] }] as unknown as WhatsAppAccountSummary[];
    const runtime = {
      runtimeBindingId: 'bot-mag', whatsAppAccountId: 'mag', whatsAppSessionId: 'wa-mag', whatsAppSessionWid: '351999000101@c.us',
      whatsAppSessionState: 'DISCONNECTED', whatsAppSessionLastReadyAt: null, whatsAppSessionLoggedOut: true, bot: { running: true }
    } as unknown as AccountRuntimeState;
    const [group] = whatsAppAccountGroups(rows, [runtime], []);
    expect(group?.loggedOut).toBe(true);
    const readiness = accountReadiness(group!, '401: logged out from another device');
    expect(readiness).toMatchObject({ ready: false, shortLabel: 'Logged out', message: "WhatsApp logged this account's linked device out." });
    expect(readiness.description).toContain('Link the primary device again');
    expect(readiness.description).not.toContain('Restart the bot');
  });
});
