import { describe, expect, it } from 'vitest';
import { accountNavigationParams, resolveAccountSelection } from '../src/platform/operatorConsole/client/src/app/accountSelection';
import { whatsAppAccountGroups, type WhatsAppAccountGroup } from '../src/platform/operatorConsole/client/src/pages/sessions/accountModel';
import type { AccountRuntimeState, WhatsAppAccountSummary, WhatsAppSessionSummary } from '../src/platform/operatorConsole/client/src/types';
import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';
import type { OperatorConsoleModuleManifest } from '../src/platform/operatorConsole/types';

function account(id: string, runtimeId?: string): WhatsAppAccountGroup {
  return { id, displayLabel: id, whatsAppAccountId: id, whatsAppAccountDisplayName: id, whatsAppAccountWid: `${id}@c.us`,
    whatsAppAccountPhoneNumber: id, whatsAppAccountFormattedPhoneNumber: id, providerLinks: [],
    whatsAppSessionId: `session-${id}`, whatsAppSessionDisplayName: id, wid: `${id}@c.us`, state: 'READY', lastReadyAt: null,
    sessionCount: 1, runtimeCount: runtimeId ? 1 : 0, runningRuntimes: 0, enabledRuntimes: 1,
    sessions: [{ whatsAppSessionId: `session-${id}` } as WhatsAppSessionSummary],
    runtimes: runtimeId ? [{ runtimeBindingId: runtimeId, whatsAppSessionId: `session-${id}`, whatsAppSessionLastReadyAt: null, bot: { running: false } } as AccountRuntimeState] : [] };
}

describe('account navigation', () => {
  const accounts = [account('a', 'runtime-a'), account('b', 'runtime-b'), account('unlinked')];
  it('honors account links ahead of a conflicting remembered runtime', () => {
    expect(resolveAccountSelection(accounts, new URLSearchParams('account=b&runtimeBindingId=runtime-a'), 'a', 'runtime-a')?.id).toBe('b');
  });
  it('preserves existing runtime deep links and fails closed for unavailable accounts', () => {
    expect(resolveAccountSelection(accounts, new URLSearchParams('runtimeBindingId=runtime-b'), 'a', 'runtime-a')?.id).toBe('b');
    expect(resolveAccountSelection(accounts, new URLSearchParams('account=deleted'), 'a', 'runtime-a')).toBeNull();
  });
  it('keeps the selected tab but clears chat and scope identifiers when switching', () => {
    const params = accountNavigationParams(new URLSearchParams('account=a&runtimeBindingId=runtime-a&chatId=private-a&scopeId=scope-a&cursor=page-2&tab=runtime'), accounts[1]!, true);
    expect(Object.fromEntries(params)).toEqual({ account: 'b', runtimeBindingId: 'runtime-b', tab: 'runtime' });
  });
  it('does not carry another bot into an account without a runtime', () => {
    const params = accountNavigationParams(new URLSearchParams('runtimeBindingId=runtime-a&chatId=private-a'), accounts[2]!, true);
    expect(Object.fromEntries(params)).toEqual({ account: 'unlinked' });
  });
  it('follows a linking session when WhatsApp assigns its final account identity', () => {
    expect(resolveAccountSelection(accounts, new URLSearchParams('session=session-b&account=session:temporary'), 'a', 'runtime-a')?.id).toBe('b');
  });
  it('keeps a QR-link session visible before it has an account or phone number', () => {
    const groups = whatsAppAccountGroups([], [], [{ whatsAppSessionId: 'wa-link-new', whatsAppSessionDisplayName: 'wa-link-new', whatsAppAccountId: null, whatsAppSessionState: 'QR_WAITING', whatsAppSessionWid: null } as WhatsAppSessionSummary]);
    expect(groups).toHaveLength(1);
    expect(groups[0]).toMatchObject({ id: 'session:wa-link-new', displayLabel: 'New account', runtimeCount: 0 });
    const params = accountNavigationParams(new URLSearchParams('account=a&runtimeBindingId=runtime-a'), groups[0]!, true);
    expect(Object.fromEntries(params)).toEqual({ session: 'wa-link-new' });
  });
  it('declares account connection shortcuts and provider tabs in backend navigation metadata', () => {
    const manifest = workspacePresentation({ id: 'accounts', pages: [{ id: 'whatsapp-accounts-providers', path: '/platform/whatsapp-accounts-providers' }] } as OperatorConsoleModuleManifest);
    expect(manifest.pages[0]).toMatchObject({ title: 'Accounts & devices', navHidden: false, runtimeContext: 'hidden', accountNavigation: {
      label: 'Accounts', connectLabel: 'Connect account', icon: 'qr-code', tabs: [
        { id: 'telephony', label: 'Telephony' }, { id: 'primary', label: 'Primary device' }, { id: 'linked', label: 'Linked devices' }
      ]
    } });
  });
  it('omits inactive identityless records and old orphan sessions from Accounts', () => {
    const rows = [
      { whatsAppAccountId: 'linked', displayName: 'Phone', wid: '351900000000@c.us', sessionIds: ['live'], providerLinks: [] },
      { whatsAppAccountId: 'legacy', displayName: 'Phone', wid: null, sessionIds: ['legacy'], providerLinks: [{ status: 'LINKED' }] }
    ] as WhatsAppAccountSummary[];
    const sessions = [
      { whatsAppSessionId: 'legacy', whatsAppAccountId: 'legacy', whatsAppSessionWid: '351900000000@c.us', whatsAppSessionState: 'DISCONNECTED' },
      { whatsAppSessionId: 'old-orphan', whatsAppAccountId: null, whatsAppSessionWid: null, whatsAppSessionState: 'UNLINKED' }
    ] as WhatsAppSessionSummary[];
    expect(whatsAppAccountGroups(rows, [], sessions).map(row => row.id)).toEqual(['linked']);
  });
  it('keeps accounts with an active link or configured runtime before their identity is known', () => {
    const rows = ['linking', 'configured'].map(id => ({ whatsAppAccountId: id, displayName: id, wid: null, sessionIds: [], providerLinks: [] })) as unknown as WhatsAppAccountSummary[];
    const sessions = [{ whatsAppSessionId: 'new-link', whatsAppAccountId: 'linking', whatsAppSessionState: 'PAIRING_CODE_WAITING' }] as WhatsAppSessionSummary[];
    const runtime = { ...account('configured', 'runtime-new').runtimes[0]!, whatsAppAccountId: 'configured' } as AccountRuntimeState;
    expect(whatsAppAccountGroups(rows, [runtime], sessions).map(row => row.id)).toEqual(['configured', 'linking']);
  });
});
