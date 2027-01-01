import { accountTitle, FleetConnections, inventoryPath, registrationFor } from '../runtime/FleetConnections';
import type { Directory } from '../runtime/botLibrary';
import { useHeaderSlot } from '../../layout/HeaderSlots';
import { PageSearch } from '../../components/PageSearch';
import { PageActions } from '../../components/PageActions';
import { Alert, Button, Space, WorkspaceCollection, BodyText, useMediaQuery } from '#ui';
import { Cable, Monitor, Phone, Smartphone } from "../../components/ActionSymbols";
import { ChevronRight, Plus } from "#ui/icons";
import { useEffect, useRef, useState, type ReactNode } from 'react';
import { Link, useNavigate } from 'react-router-dom';
import { accountNavigationParams } from '../../app/accountSelection';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { withQueryParams } from '../../api/client';
import { EmptyState, EntityRow, RowIcon, Section, formatWhen, type Tone } from '../../components/modern';
import { ForecastMessage, type Forecast } from '../primaryDevice/PlacementForecast';
import { appName, slotState, type SlotView } from '../primaryDevice/primaryDeviceModel';
import { accountReadiness, type WhatsAppAccountGroup } from './accountModel';

type DeviceTab = 'telephony' | 'primary' | 'linked';
export type LinkedDevice = 'bot' | 'web';
type Stage = { label: string; tone: Tone; detail?: string | undefined };
interface TenantNumber { id: string; number: string | null; label: string | null; accountId: string | null; lifecycle: string; onCard: boolean }
interface NumberInventory { available: boolean; numbers?: TenantNumber[] }
interface PhoneInventory { available: boolean; slots?: SlotView[]; preview?: Forecast | null }

export function lifecycleDestination(path: string, account: WhatsAppAccountGroup, tab?: DeviceTab, device?: LinkedDevice): string {
  const params = accountNavigationParams(new URLSearchParams(), account, false);
  if (tab) params.set('tab', tab);
  else if (!account.whatsAppAccountId) params.set('tab', 'overview');
  if (device) params.set('device', device);
  return path + '?' + params.toString();
}

export function botLinkStage(account: WhatsAppAccountGroup): Stage {
  const link = account.providerLinks.find(item => item.providerId === 'whatsmeow');
  if (link?.status === 'MISMATCHED') return { label: 'Different number', tone: 'critical' };
  if (link?.status === 'ERROR') return { label: 'Link error', tone: 'critical' };
  if (account.loggedOut) return { label: 'Logged out', tone: 'critical' };
  if (link?.status === 'LINKING' || account.state === 'PAIRING_CODE_WAITING' || account.state === 'QR_WAITING') return { label: 'Pairing', tone: 'info' };
  if (link?.status === 'UNLINKED' || account.state === 'UNLINKED') return { label: 'Unlinked', tone: 'warning' };
  const readiness = accountReadiness(account);
  return { label: readiness.ready ? 'Online' : readiness.shortLabel, tone: readiness.ready ? 'ok' : 'warning' };
}

export function viewerLinkStage(account: WhatsAppAccountGroup): Stage {
  const link = account.viewerLink;
  if (!link) return { label: link === undefined ? 'Unknown' : 'No link recorded', tone: 'neutral' };
  const states: Record<typeof link.status, Stage> = {
    LINKED: { label: 'Linked', tone: 'ok', detail: link.lastReadyAt ? 'Last verified ' + formatWhen(link.lastReadyAt) : 'Recorded link' },
    UNLINKED: { label: 'Unlinked', tone: 'warning' },
    MISMATCHED: { label: 'Different number', tone: 'critical' },
    ERROR: { label: 'Link error', tone: 'critical' },
    LINKING: { label: 'Pairing', tone: 'info' }
  };
  return states[link.status];
}

function phoneStage(id: string | null, inventory: PhoneInventory | null, failed: boolean): Stage {
  if (failed) return { label: 'Inventory unavailable', tone: 'warning' };
  if (!inventory) return { label: 'Loading…', tone: 'neutral' };
  if (!inventory.available) return { label: 'External device', tone: 'neutral' };
  const slot = id && registrationFor(inventory, id);
  if (!slot) return { label: 'No registration recorded', tone: 'neutral' };
  const state = slotState(slot.state);
  return { label: slot.state === 'registered' ? 'Registered' : state.text, tone: state.tone,
    detail: [appName(slot.app), 'Android user ' + slot.androidUser, slot.checkedAt && formatWhen(slot.checkedAt)].filter(Boolean).join(' · ') };
}

function numberStage(account: WhatsAppAccountGroup, inventory: NumberInventory | null, failed: boolean): Stage {
  if (failed) return { label: 'Number source unavailable', tone: 'warning' };
  if (!inventory) return { label: 'Loading…', tone: 'neutral' };
  const managed = account.whatsAppAccountId && inventory.numbers?.find(number => number.accountId === account.whatsAppAccountId);
  if (managed) return { label: 'Dovecote', tone: 'info', detail: managed.label ?? undefined };
  return { label: account.whatsAppAccountPhoneNumber ? 'External number' : 'Number pending', tone: 'neutral' };
}

function AccountDirectoryItem(props: {
  account: WhatsAppAccountGroup;
  path: string;
  inventory: PhoneInventory | null;
  assignedBot?: string | undefined;
  spare: boolean;
  activeTab?: DeviceTab | undefined;
  linkedDevice?: LinkedDevice | undefined;
  selected?: boolean | undefined;
}) {
  const { account, path } = props;
  const link = useRef<HTMLAnchorElement>(null);
  const wasSelected = useRef(props.selected);
  useEffect(() => {
    if (wasSelected.current && !props.selected && window.matchMedia('(width < 840px)').matches) {
      link.current?.focus();
    }
    wasSelected.current = props.selected;
  }, [props.selected]);
  const bot = botLinkStage(account);
  const primary = props.inventory && phoneStage(account.whatsAppAccountId, props.inventory, false);
  const viewer = viewerLinkStage(account);
  const title = accountTitle(account);
  const label = title === account.displayLabel ? null : account.displayLabel;
  return <EntityRow
    linkRef={link} selected={props.selected}
    to={lifecycleDestination(path, account, props.activeTab, props.linkedDevice)}
    title={title}
    leading={<RowIcon><Phone size={19} /></RowIcon>}
    subtitle={[label, props.spare && 'Unassigned', props.assignedBot && props.assignedBot !== label && 'Assigned to ' + props.assignedBot, 'Bot ' + bot.label, primary && 'Primary ' + primary.label,
      primary && viewer.tone !== 'neutral' && 'Web ' + viewer.label].filter(Boolean).join(' · ')}
    tone={bot.tone === 'warning' || bot.tone === 'critical' ? bot.tone : undefined}
    trailing={<ChevronRight size={16} aria-hidden="true" />}
  />;
}

function AccountConnections(props: {
  account: WhatsAppAccountGroup; path: string; numbers: NumberInventory | null; phone: PhoneInventory | null;
  numbersFailed: boolean; phoneFailed: boolean;
}) {
  const { account, path } = props;
  const number = account.whatsAppAccountFormattedPhoneNumber ?? account.whatsAppAccountPhoneNumber;
  const connections = [
    { title: 'Telephony', Icon: Phone, stage: numberStage(account, props.numbers, props.numbersFailed),
      context: number, to: lifecycleDestination(path, account, 'telephony') },
    { title: 'Primary Device', Icon: Smartphone, stage: phoneStage(account.whatsAppAccountId, props.phone, props.phoneFailed),
      to: lifecycleDestination(path, account, 'primary') },
    { title: 'Bot Connection', Icon: Cable, stage: botLinkStage(account), to: lifecycleDestination(path, account, 'linked', 'bot') },
    { title: 'WhatsApp Web Viewer', Icon: Monitor, stage: viewerLinkStage(account), to: lifecycleDestination(path, account, 'linked', 'web') }
  ];
  return <div className="m-list account-connections">{connections.map(({ title, Icon, stage, context, to }) =>
    <EntityRow key={title} to={to} title={title}
      leading={<RowIcon tone={stage.tone}><Icon size={18} aria-hidden="true" /></RowIcon>}
      subtitle={[stage.label, context, stage.detail].filter(Boolean).join(' · ')}
      trailing={<ChevronRight size={16} aria-hidden="true" />} />
  )}</div>;
}

export function AccountLifecycle(props: Pick<RoutedPageProps, 'page' | 'refreshKey' | 'onAuthLost' | 'manifest'> & {
  directory: Directory | undefined;
  accounts: WhatsAppAccountGroup[]; activeTab?: DeviceTab | undefined; linkedDevice?: LinkedDevice | undefined;
  named?: boolean; compact?: boolean | undefined; selectedId?: string | undefined; connect?: string | null;
  onConnect?: (number: string) => ReactNode; onCloseConnect?: () => void;
}) {
  const { page, refreshKey, onAuthLost } = props;
  const desktop = Boolean(useHeaderSlot('search'));
  // Keep the search command with the list when the detail pane replaces it.
  const split = useMediaQuery('(min-width: 840px)');
  const numbers = useOptionalPageData<NumberInventory>(props.compact ? null : '/api/v1/dovecote/inventory', refreshKey, onAuthLost);
  const phone = useOptionalPageData<PhoneInventory>(props.compact ? null : inventoryPath, refreshKey, onAuthLost);
  const [query, setQuery] = useState('');
  const navigate = useNavigate();
  const term = query.trim().toLowerCase();
  const bots = new Map(props.directory?.bots.map(b => [b.whatsAppAccountId, b]));
  const visible = props.accounts.filter(account => [bots.get(account.id)?.name, bots.get(account.id)?.id, account.displayLabel, account.id, account.whatsAppAccountPhoneNumber, account.whatsAppAccountFormattedPhoneNumber]
    .some(text => text?.toLowerCase().includes(term)));
  const available = (numbers.data?.numbers ?? []).filter(number => number.accountId === null && number.number && number.lifecycle === 'active' && number.onCard);
  const chosen = available.find(number => number.id === props.connect);
  const pool = !props.named && !phone.error && phone.data?.available ? phone.data : null;
  const selected = props.named ? props.accounts[0] : undefined;
  const directoryRows = (accounts: WhatsAppAccountGroup[]) => accounts.map(account =>
    <AccountDirectoryItem assignedBot={bots.get(account.id)?.name} spare={!!props.directory && !!account.whatsAppAccountId && !bots.has(account.id)} inventory={pool} key={account.id} account={account} path={page.path} activeTab={props.activeTab} linkedDevice={props.linkedDevice} selected={props.selectedId === account.id} />);
  return <div className="m-page">
    {!props.named && (!props.compact || desktop) && <PageActions primary={{ id: 'connect-account', label: 'Connect account', icon: <Plus size={18} />,
      run: () => navigate(withQueryParams(page.path, { connect: 'external' })) }} />}

    {phone.data?.preview?.activity?.kind === 'step' && <Alert tone="info" withIcon
      title={phone.data.preview.activity.text} action={<Link to="/operations/primary-device">View Progress</Link>} />}
    {selected?.whatsAppAccountId && <FleetConnections focus="account" accountId={selected.whatsAppAccountId}
      manifest={props.manifest} data={props.directory} inventory={phone.data} failed={!!phone.error} />}
    <Section flush title={props.named ? 'Connections' : desktop ? undefined : 'Accounts'}>
      {!props.named && (!props.compact || split) && (props.accounts.length > 1 || query) ? <PageSearch label="Search accounts" query={query} onQuery={setQuery} /> : null}
      {numbers.error ? <Alert tone="warning" title="Number inventory unavailable" detail={numbers.error} action={<Button onClick={numbers.reload}>Retry</Button>} /> : null}
      {phone.error ? <Alert tone="warning" title="Primary device inventory unavailable" detail={phone.error} action={<Button onClick={phone.reload}>Retry</Button>} /> : null}
      {selected ? <AccountConnections account={selected} path={page.path} numbers={numbers.data} phone={phone.data}
        numbersFailed={Boolean(numbers.error)} phoneFailed={Boolean(phone.error)} />
        : !visible.length ? <EmptyState title={query ? 'No matching accounts' : 'No accounts connected'} />
        : <WorkspaceCollection className="m-list account-directory">{directoryRows(visible)}</WorkspaceCollection>}
    </Section>
    {pool && pool.preview?.activity?.kind !== 'step' && <Section flush title="Device Pool" actions={<Link to="/operations/primary-device">View Pool</Link>}>
      {pool.preview ? <ForecastMessage forecast={pool.preview} /> : <BodyText type="secondary">Placement unavailable</BodyText>}
    </Section>}
    {!props.named && available.length > 0 && <Section title="Available Dovecote Numbers">
      {available.map(number => <div key={number.id} className="account-number-choice">
        <BodyText>{[number.label, number.number].filter(Boolean).join(' · ')}</BodyText>
        <Link to={withQueryParams(page.path, { connect: number.id })}>Connect this number</Link>
      </div>)}
    </Section>}
    {props.connect && (props.connect === 'external' || chosen ? props.onConnect?.(chosen?.number ?? '') :
      <Alert tone="info" title={numbers.loading ? 'Checking the selected number…' : 'This number is unavailable for registration'}
        action={<Space><Button onClick={props.onCloseConnect}>Back to accounts</Button></Space>} />)}
  </div>;
}
