import type { ReactNode } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Alert, Button } from '#ui';
import { Bot, Link2, MessageCircle, Smartphone } from '../../components/ActionSymbols';
import { AccountAvatar } from '../../components/AccountAvatar';
import { Section, StatusLabel, type Tone } from '../../components/modern';
import { withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorChoices } from '../../app/AccountContext';
import type { RoutedPageProps } from '../../app/routes';
import type { WhatsAppAccountGroup } from '../sessions/accountModel';
import { androidUserLabel, appName, slotState, type SlotView } from '../primaryDevice/primaryDeviceModel';
import type { Directory } from './botLibrary';

export interface RegistrationInventory { available: boolean; slots?: SlotView[] }
export const inventoryPath = '/api/v1/primary-device/inventory';

export function registrationFor(inventory: RegistrationInventory | null, id: string) {
  const slots = inventory?.slots?.filter(s => !s.movedTo && s.account?.whatsAppAccountId === id);
  return slots?.find(s => s.state === 'registered') ?? slots?.[0];
}

export function accountTitle(group: WhatsAppAccountGroup) {
  return group.whatsAppAccountFormattedPhoneNumber || group.whatsAppAccountPhoneNumber || group.displayLabel;
}

function Node({ label, title, icon, to, status, tone = 'neutral', current }: {
  label: string; title: string; icon: ReactNode; to?: string | undefined; status: string; tone?: Tone; current: boolean
}) {
  const content = <>{icon}<span className="fleet-copy"><span>{label}</span><strong>{title}</strong>
    <StatusLabel tone={tone}>{status}</StatusLabel></span></>;
  return to && !current ? <Link className="fleet-node" to={to}>{content}</Link>
    : <div className="fleet-node" aria-current={current ? 'page' : undefined}>{content}</div>;
}

type MapProps = Pick<RoutedPageProps, 'manifest'> & {
  accountId: string; data: Directory | undefined; inventory: RegistrationInventory | null;
  failed: boolean; focus: 'bot' | 'account';
};

/** One device may host many unrelated accounts. Only the server's assignment identifies a bot. */
export function FleetConnections({ manifest, accountId, data, inventory, failed, focus }: MapProps) {
  const context = useOperatorChoices();
  const location = useLocation();
  const back = new URLSearchParams(location.search);
  back.delete('returnTo');
  const returnTo = location.pathname + (back.size ? '?' + back : '');
  const pages = manifest.modules.flatMap(m => m.pages);
  const roster = pages.find(p => p.id === 'crews');
  const accounts = pages.find(p => p.accountNavigation);
  const pool = pages.find(p => p.id === 'primary-device' && !p.navHidden);
  const history = pages.find(p => p.id === 'operator-history');
  const bot = data?.bots.find(b => b.whatsAppAccountId === accountId);
  const sender = data?.accounts.find(a => a.id === accountId);
  const group = context?.accounts.find(a => a.whatsAppAccountId === accountId);
  const slot = registrationFor(inventory, accountId);
  const device = slot && slotState(slot.state);
  const link = group?.providerLinks.find(p => p.providerId === 'whatsmeow');
  const runtime = group?.runtimes.find(r => r.runtimeBindingId === sender?.bindingId);
  const running = runtime?.bot.running;
  const state = group?.state ?? sender?.state;
  const linked = group?.loggedOut ? 'Logged out' : link?.status === 'MISMATCHED' ? 'Different number'
    : link?.status === 'ERROR' ? 'Link error' : link?.status === 'LINKING' ? 'Pairing'
    : link?.status === 'UNLINKED' || state === 'UNLINKED' ? 'Unlinked'
    : link?.status === 'LINKED' || state === 'READY' ? 'Linked' : 'Link unverified';
  const assignment = bot ? running === undefined ? 'Runtime unknown' : running ? 'Running' : 'Stopped'
    : !data ? 'Assignment unknown' : sender?.retiredAt ? 'Retired' : sender?.ready ? 'Available' : 'No assignment';
  return <Section title="Connection Map" actions={history && sender?.bindingId &&
    <Link to={withQueryParams(history.path, { statsView: 'account', statsAccount: sender.bindingId, returnTo })}>Account history</Link>}>
    <div className="fleet-map" data-ui="fleet-map">
      <Node label="Bot" title={bot?.name ?? (data ? 'Unassigned' : 'Unknown')} status={assignment}
        tone={bot && running ? 'ok' : 'neutral'} current={focus === 'bot'}
        icon={bot?.avatar ? <AccountAvatar name={bot.name} src={bot.avatar} size={38} /> : <Bot size={32} />}
        to={roster && bot ? withQueryParams(roster.path, { botId: bot.id, returnTo }) : undefined} />
      <Link2 size={17} aria-hidden="true" />
      <Node label="WhatsApp account" title={group ? accountTitle(group) : sender?.name ?? 'Account unavailable'}
        icon={<MessageCircle size={32} />} current={focus === 'account'} status={linked}
        tone={linked === 'Linked' ? 'ok' : 'warning'}
        to={accounts && group ? withQueryParams(accounts.path, { account: accountId, tab: 'overview', returnTo }) : undefined} />
      <Link2 size={17} aria-hidden="true" />
      <Node label="Primary device" current={false} icon={<Smartphone size={32} />}
        title={slot ? androidUserLabel(slot.androidUser) : failed ? 'Inventory unavailable' : !inventory ? 'Checking…'
          : !inventory.available ? 'External device' : 'No registration recorded'}
        tone={device?.tone ?? 'neutral'} status={slot && device ? appName(slot.app) + ' · ' + (slot.state === 'registered' ? 'Registered' : device.text) : 'Registration unknown'}
        to={pool && inventory?.available ? withQueryParams(pool.path, { slot: slot?.key, returnTo }) : undefined} />
    </div>
    {!bot && sender?.ready && !sender.retiredAt && roster &&
      <Link to={withQueryParams(roster.path, { newBot: accountId, returnTo })}>Create bot with this account</Link>}
  </Section>;
}

export function BotConnections(props: Pick<RoutedPageProps, 'manifest' | 'refreshKey' | 'onAuthLost'> & {
  accountId: string; data: Directory
}) {
  const phone = useOptionalPageData<RegistrationInventory>(inventoryPath, props.refreshKey, props.onAuthLost);
  return <>
    <FleetConnections {...props} inventory={phone.data} failed={!!phone.error} focus="bot" />
    {phone.error && <Alert tone="warning" title="Primary device inventory unavailable" action={<Button onClick={phone.reload}>Retry</Button>} />}
  </>;
}
