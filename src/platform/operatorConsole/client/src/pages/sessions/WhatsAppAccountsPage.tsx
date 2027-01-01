import {
  useFeedback, Alert, Button, Accordion, DrawerPanel, Empty, Input, ListDetail, ComboBox, Space,
  BodyParagraph,
} from "#ui";
import { AccountEvidence } from '../runtime/AccountEvidence';
import { ActionIcon } from '../../components/ActionIcon';
import { ProfilePicker } from '../../components/ProfilePicker';
import { ContextualExtensions } from '../plugins/ConsoleExtensions';
import { AccountTelephony } from '../dovecote/DovecotePage';
import { CloudConnectionPanel } from './CloudConnectionPanel';
import { PrimaryDeviceConnect } from './PrimaryDeviceConnect';
import { AccountLifecycle, type LinkedDevice } from './AccountLifecycle';
import { DeviceLinkButton, PrimaryDeviceAccountPanel, startDeviceLink, useDeviceAccountPolling } from './PrimaryDeviceAccountPanel';
import { finished, isDeviceAccountView, PRIMARY_DEVICE_API, type OnboardingView } from '../primaryDevice/primaryDeviceModel';
import { NativeActionsPanel } from '../whatsapp/NativeActionsPanel';
import { SyncChatsAndContacts } from '../whatsapp/SyncChatsAndContacts';
import { useAccountContext } from '../../app/AccountContext';
import { useBotLibrary, type Directory } from '../runtime/botLibrary';
import { accountTitle } from '../runtime/FleetConnections';
import { AccountAvatar, identityRenderers } from '../../components/AccountAvatar';
import { navIcon } from '../../components/NavigationIcon';
import { selectAccountRuntime, accountWhatsappReady, accountHasPriorLinkedIdentity, accountReadiness, linkedConnectionDescription, type WhatsAppAccountGroup } from './accountModel';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';

import { Play, RotateCw, ShieldAlert, Square } from "../../components/ActionSymbols";
import { Trash2 } from "#ui/icons";
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import {
  DetailBody, DetailHeader, EmptyState, FactList, Section, SettingRow, ButtonRow, ComboRow,
  StatusLabel, formatWhen, type Tone
} from '../../components/modern';
import { AccountRuntimePanel } from '../runtime/ContainerRuntimePage';
import { WhatsAppWebConnectionPanel } from '../whatsappWeb/WhatsAppWebConnectionPanel';
import type { WhatsAppProviderLinkSummary, WhatsAppSessionProviderLinkState, WhatsAppSessionLinkState } from '../../types';
import { api, errorMessage } from '../../api/client';
import {
  whatsAppAccountRecoveryAction,
  type WhatsAppAccountRecoveryAction
} from './whatsAppAccountState';

interface PairingCodeRequestResult {
  code?: string | undefined;
  pending?: boolean | undefined;
  canceled?: boolean | undefined;
  linked?: boolean | undefined;
}

/**
 * The account's one WhatsApp connection (whatsappLinkService.ts, whatsappConnection.ts): a whatsmeow linked device.
 * There is no provider choice and no other bot connection; the WhatsApp Web viewer links its own device on its tab.
 */
const CONNECTION_PROVIDER_ID = 'whatsmeow';

export function WhatsAppAccountsProvidersPage(props: RoutedPageProps): ReactElement {
  return (
    <div className="m-page whatsapp-accounts-providers-page">
      <WhatsAppAccountsWorkspace {...props} />
    </div>
  );
}

type AccountTab = 'telephony' | 'primary' | 'linked';

/** The stored link of the account's WhatsApp connection; links of other providers, from before, are ignored. */
function connectionLinkForAccount(account: WhatsAppAccountGroup): WhatsAppProviderLinkSummary | undefined {
  return (account.providerLinks ?? []).find((link) => link.providerId === CONNECTION_PROVIDER_ID);
}

function usesWebViewer(tab: AccountTab | undefined, params: URLSearchParams): boolean {
  return tab === 'linked' && (params.get('device') === 'web' || params.get('tab') === 'web');
}

function WhatsAppAccountsWorkspace(props: RoutedPageProps): ReactElement {
  const context = useAccountContext();
  const [params, setParams] = useSearchParams();
  const [group, filterGroup] = useState('');
  const library = useBotLibrary(props.refreshKey);
  const data = library.data;
  const assigned = new Set(data?.bots.map(b => b.whatsAppAccountId));
  const retired = new Set(data?.accounts.filter(a => a.retiredAt).map(a => a.id));
  const groups = [
    { value: 'assigned', label: 'Assigned', accounts: context.accounts.filter(a => assigned.has(a.id)) },
    { value: 'spare', label: 'Unassigned', accounts: context.accounts.filter(a => a.whatsAppAccountId && !assigned.has(a.id) && !retired.has(a.id)) },
    { value: 'pending', label: 'Connecting', accounts: context.accounts.filter(a => !a.whatsAppAccountId) }
  ].filter(g => g.accounts.length);
  const chosen = groups.find(g => g.value === group);
  const directory = chosen ? [chosen] : groups;
  const accountPage = context.settingsPage ?? props.page;
  const runtimePage = props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'containerRuntime');
  const tabs = (context.settingsPage?.accountNavigation?.tabs ?? []).map(tab => ({ ...tab, icon: navIcon(tab.icon) }));
  const tabParam = params.get('tab');
  const tab: AccountTab | undefined = tabParam === 'primary' || tabParam === 'telephony' ? tabParam
    : tabParam === 'overview' ? undefined : tabParam || params.has('session') ? 'linked' : undefined;
  const scoped = ['account', 'session', 'runtimeBindingId', 'tab'].some(key => params.has(key));
  const account = scoped ? context.selectedAccount : null;
  const back = () => setParams({});
  return <AsyncBoundary state={context.state}>
    {() => <ListDetail className="account-directory-workspace" selected={Boolean(account)}
      list={<>
        {scoped && !account ? <Alert tone="warning" title="This account is unavailable." /> : null}
        {library.error && <Alert tone="warning" title="Bot assignments unavailable" action={<Button onClick={library.reload}>Retry</Button>} />}
        {data && groups.length > 1 && <ComboBox aria-label="Filter accounts by assignment" value={chosen?.value ?? ''} onChange={filterGroup}
          {...identityRenderers(id => (groups.find(group => group.value === id)?.accounts ?? context.accounts)
            .map(a => ({ name: a.displayLabel, src: a.profilePictureUrl })))}
          options={[{ value: '', label: 'All accounts' }, ...groups.map(({ value, label }) => ({ value, label }))]} />}
        <AccountLifecycle {...props} page={accountPage} accounts={data ? directory.flatMap(group => group.accounts) : context.accounts} directory={data}
          selectedId={account?.id} compact={Boolean(account)}
          activeTab={tab} linkedDevice={tab === 'linked' ? (usesWebViewer(tab, params) ? 'web' : 'bot') : undefined} connect={params.get('connect')} onCloseConnect={back}
          onConnect={number => <DrawerPanel title="Connect account" open onDismiss={back} unmountOnClose>
            <LinkWhatsAppAccountForm key={number} initialNumber={number} onStarted={context.selectLinkSession} />
          </DrawerPanel>} />
        {!account && !chosen && <AccountEvidence data={data} onChanged={context.refresh} />}
      </>}
      detail={account && <div className="account-settings-workspace">
        <AccountDetail directory={data} key={account.id} account={account} tab={tab} tabs={tabs}
          onTab={nextTab => { const next = new URLSearchParams(params); next.set('tab', nextTab); next.delete('device'); setParams(next); }}
          runtimeApiPath={runtimePage?.apiPath ?? '/api/v1/container-runtime'} routed={{ ...props, page: accountPage }}
          onChanged={context.refresh} onDeleted={() => { back(); context.refresh(); }} />
      </div>} />}
  </AsyncBoundary>;
}

function AccountDetail(props: {
  directory: Directory | undefined;
  account: WhatsAppAccountGroup;
  tab: AccountTab | undefined;
  tabs: Array<{ id: AccountTab; label: string; icon: ReactNode }>;
  onTab: (tab: AccountTab) => void;
  runtimeApiPath: string;
  routed: RoutedPageProps;
  onChanged: () => void;
  onDeleted: () => void;
}): ReactElement {
  const [params, setParams] = useSearchParams();
  const web = usesWebViewer(props.tab, params);
  const runtime = selectAccountRuntime(props.account.runtimes);
  const accountHome = props.tab === undefined;
  const accountProfiles = useOptionalPageData<Array<{ id: string; kind: string; name: string }>>(accountHome && runtime?.runtimeBindingId
    ? '/api/v1/scopes/list?' + new URLSearchParams({ runtimeBindingId: runtime.runtimeBindingId }) : null, props.routed.refreshKey, props.routed.onAuthLost);
  const toolProfiles = accountProfiles.data?.filter(profile => profile.kind !== 'GLOBAL') ?? [];
  const activeProfile = toolProfiles.find(profile => profile.id === params.get('toolProfile'))?.id;
  const devices = [
    { value: 'bot', label: 'Bot connection' },
    { value: 'web', label: 'WhatsApp Web viewer' }
  ];
  const selectDevice = (value: string) => {
    const next = new URLSearchParams(params);
    next.set('tab', 'linked'); next.set('device', value); setParams(next);
  };
  return <>
    <DetailHeader visibleTabs
      leading={<AccountAvatar name={props.account.displayLabel} src={props.account.profilePictureUrl} size={40} />}
      title={accountTitle(props.account)}
      subtitle={accountTitle(props.account) !== props.account.displayLabel ? props.account.displayLabel : 'WhatsApp account'}
      tabs={accountHome ? undefined : props.tabs}
      activeTab={props.tab}
      onTab={(id) => props.onTab(id as AccountTab)}
    />
    <DetailBody>
      {props.tab === 'linked' ? <div className="account-linked-choice"><ComboBox<string> className="account-linked-selector" aria-label="Linked device" value={web ? 'web' : 'bot'}
            options={devices} onChange={selectDevice} /></div> : null}
      {accountHome && props.account.whatsAppAccountId && <AccountEvidence accountId={props.account.whatsAppAccountId}
        data={props.directory} onChanged={props.onChanged} />}
      {accountHome ? <AccountLifecycle {...props.routed} directory={props.directory} named accounts={[props.account]} /> : null}
      {props.tab === 'telephony' ? <AccountTelephony accountId={props.account.whatsAppAccountId}
        number={props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber}
        refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} /> : null}
      {props.tab === 'primary' ? <SessionWorkspace primary account={props.account} onChanged={props.onChanged}
        refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} /> : null}
      {props.tab === 'linked' && !web ? <>
        {props.account.whatsAppAccountId ? <AccountRuntimePanel apiPath={props.runtimeApiPath} whatsAppAccountId={props.account.whatsAppAccountId}
          runtimeBindingId={runtime?.runtimeBindingId} refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} runtimeContext={props.routed.runtimeContext} /> : null}
        <SessionWorkspace
          account={props.account}
          onChanged={props.onChanged}
          refreshKey={props.routed.refreshKey}
          onAuthLost={props.routed.onAuthLost}
        />
      </> : null}
      {web ? <WhatsAppWebConnectionPanel runtimeBindingId={runtime?.runtimeBindingId} whatsAppSessionId={props.account.whatsAppSessionId} label={props.account.displayLabel}
        refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} /> : null}
      {accountHome && runtime && props.account.whatsAppAccountId ? <>
        <CloudConnectionPanel binding={runtime.runtimeBindingId} accountType={props.account.appType} onChanged={props.onChanged} />
        <Section boxed title="Account Tools">
          <ButtonRow><SyncChatsAndContacts runtimeBindingId={runtime.runtimeBindingId} onSynced={props.onChanged} /></ButtonRow>
          {toolProfiles.length > 0 && <ComboRow label="Bot Profile">
            <ProfilePicker aria-label="Bot Profile for account tools" placeholder="Choose a Bot Profile"
              value={activeProfile ?? null} options={toolProfiles.map(p => ({ value: p.id, label: p.name }))}
              onChange={id => { const next = new URLSearchParams(params); next.set('toolProfile', id); setParams(next); }} />
          </ComboRow>}
          {activeProfile && <ContextualExtensions {...props.routed} target="account" targetId={props.account.whatsAppAccountId} profileId={activeProfile} runtimeBindingId={runtime.runtimeBindingId} />}
        </Section>
      </> : null}
      {accountHome && runtime && <Section boxed>
        <NativeActionsPanel runtimeBindingId={runtime.runtimeBindingId} />
      </Section>}
      {accountHome && props.account.whatsAppAccountId && <Section boxed>
        <ButtonRow><DeleteAccountButton account={props.account} onDeleted={props.onDeleted} /></ButtonRow>
      </Section>}
    </DetailBody>
  </>;
}

export function LinkWhatsAppAccountForm(props: {
  initialNumber?: string;
  onStarted: (sessionId: string, device?: LinkedDevice) => void;
}): ReactElement {
  // With a primary device the number is enough; the manual form stays for QR codes and installs without one.
  return <PrimaryDeviceConnect initialNumber={props.initialNumber} manualLink={<ManualLinkForm {...props} />} onOpenAccount={props.onStarted} />;
}

function ManualLinkForm(props: {
  initialNumber?: string;
  onStarted: (sessionId: string) => void;
}): ReactElement {
  const { toast } = useFeedback();
  const [phoneNumber, setPhoneNumber] = useState(props.initialNumber ?? '');
  const [starting, setStarting] = useState(false);
  return (
    <div className="link-account-form">
      <BodyParagraph type="secondary">Give the bot its own WhatsApp account by linking its primary device, the same way you link WhatsApp Web. After you start, a QR code and a pairing code appear under Linked devices.</BodyParagraph>
      <SettingRow label="WhatsApp Number" help="With country code. Needed for a pairing code; leave empty to scan a QR code instead." stacked>
        <Input value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+351 912 345 678" inputMode="tel" aria-label="WhatsApp Number" />
      </SettingRow>
      <Button
        variant="primary"
        fullWidth
        icon={<Play size={15} />}
        busy={starting}
        onClick={async () => {
          setStarting(true);
          try {
            const linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
              method: 'POST',
              bodyJson: phoneNumber.trim() ? { phoneNumber: phoneNumber.trim() } : {}
            });
            toast.success('Linking started. Finish connecting on the primary device.');
            props.onStarted(linked.session.whatsAppSessionId);
          } catch (error) {
            toast.error(errorMessage(error));
          } finally {
            setStarting(false);
          }
        }}
      >
        Start linking
      </Button>
    </div>
  );
}

function DeleteAccountButton(props: { account: WhatsAppAccountGroup; onDeleted: () => void }): ReactElement {
  const { toast, dialogs } = useFeedback();
  const deleteAccount = () => {
    if (!props.account.whatsAppAccountId) {
      return;
    }
    const label = props.account.displayLabel;
    dialogs.confirm({
      title: `Delete ${label}?`,
      content: (props.account.runningRuntimes > 0
        ? `The running bot for ${label} is stopped first. Its device links and settings are removed from WAAP.`
        : `This removes ${label}, its device links and its bot from WAAP.`) + " Shared Bot Profiles, groups and communities owned by the account block deletion.",
      confirm: {
        label: 'Delete Account',
        destructive: true,
        async onPress() {
          try {
            await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(props.account.whatsAppAccountId ?? '')}`, {
              method: 'DELETE',
              bodyJson: { confirm: true, stopRunningRuntime: props.account.runningRuntimes > 0 }
            });
            toast.success('WhatsApp account deleted.');
            props.onDeleted();
          } catch (error) {
            toast.error(errorMessage(error));
          }
        },
      },
    });
  };
  return <Button destructive icon={<Trash2 size={14} />} onClick={deleteAccount}>Delete Account…</Button>;
}

function SessionWorkspace(props: {
  primary?: boolean;
  account: WhatsAppAccountGroup;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const linkState = useOptionalPageData<WhatsAppSessionLinkState>(
    props.primary ? null : `/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`,
    props.refreshKey,
    props.onAuthLost
  );
  const deviceState = useOptionalPageData<unknown>(
    `${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.account.whatsAppSessionId)}`,
    props.refreshKey,
    props.onAuthLost
  );
  return (
    <SessionLinkingPanel primary={Boolean(props.primary)}
      account={props.account}
      linkState={linkState}
      deviceState={deviceState}
      refreshKey={props.refreshKey}
      onAuthLost={props.onAuthLost}
      onChanged={props.onChanged}
    />
  );
}

function SessionLinkingPanel(props: {
  primary: boolean;
  account: WhatsAppAccountGroup;
  linkState: AsyncState<WhatsAppSessionLinkState>;
  /** The primary device's record of the account; anything but a device answer means "no primary device". */
  deviceState: AsyncState<unknown>;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { toast, dialogs } = useFeedback();
  const device = isDeviceAccountView(props.deviceState.data) ? props.deviceState.data : null;
  const [deviceJob, setDeviceJob] = useState<OnboardingView | null>(null);
  const [deviceLinkStarting, setDeviceLinkStarting] = useState(false);
  const runningDeviceJob = device?.job && !finished(device.job.state) ? device.job : null;
  useEffect(() => {
    // Pick up a connect or move that runs for this account (started elsewhere, or before a reload).
    if (runningDeviceJob && runningDeviceJob.id !== deviceJob?.id) setDeviceJob(runningDeviceJob);
  }, [runningDeviceJob, deviceJob?.id]);
  useDeviceAccountPolling(device, deviceJob, props.deviceState.reload);
  const deviceLinking = Boolean(deviceJob && !finished(deviceJob.state));
  const deviceHolds = device?.slot?.state === 'registered';
  const linkThroughDevice = async () => {
    setDeviceLinkStarting(true);
    try {
      setDeviceJob(await startDeviceLink(props.account.whatsAppSessionId, props.primary ? undefined : 'bot'));
      props.linkState.reload();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setDeviceLinkStarting(false);
    }
  };
  const deviceLink = deviceHolds ? {
    onLink: () => void linkThroughDevice(),
    busy: deviceLinkStarting || deviceLinking || Boolean(device?.busyWith) || device?.linkedDevices?.state === 'checking',
    linking: deviceLinking
  } : undefined;
  const [runtimeRecoveryAction, setRuntimeRecoveryAction] = useState<WhatsAppAccountRecoveryAction | null>(null);

  useEffect(() => {
    const active = props.linkState.data?.session?.active;
    const intervalMs = active ? 2500 : props.account.runningRuntimes > 0 ? 5000 : null;
    if (props.primary || !intervalMs) return;
    const timer = window.setInterval(() => props.linkState.reload(), intervalMs);
    return () => window.clearInterval(timer);
  }, [props.account.runningRuntimes, props.linkState, props.linkState.data?.session?.active]);

  const refresh = () => {
    props.linkState.reload();
    props.onChanged();
  };

  const connectionState = props.linkState.data ? connectionForSession(props.linkState.data.session) : undefined;
  const connectionConfirmedLinked = connectionState
    ? providerIsConfirmedLinked(connectionState)
    : Boolean(props.linkState.data?.session.wid);
  const hasPriorLink = accountHasPriorLinkedIdentity(props.account) || connectionConfirmedLinked;
  // Relinking a device WhatsApp no longer accepts replaces its saved credentials.
  const shouldResetAuth = hasPriorLink && !connectionConfirmedLinked;

  const confirmExternalLinkerRuntimeStop = (action: string): Promise<boolean> => new Promise((resolve) => {
    const reason = 'Linking starts a separate linker process that owns the WhatsApp credentials until login completes.';
    const botText = props.account.runningRuntimes === 1 ? 'running bot' : 'running bots';
    dialogs.confirm({
      title: `Stop ${botText} for ${action}?`,
      content: `${reason} The ${botText} for this account will be stopped first.`,
      confirm: { label: `Stop and ${action}`, destructive: true, onPress: () => resolve(true) },
      onDismiss: () => resolve(false)
    });
  });

  const startLinkRequest = async (stopRunningRuntime: boolean) => {
    try {
      await api('/api/v1/whatsapp-sessions/' + encodeURIComponent(props.account.whatsAppSessionId) + '/link', {
        method: 'POST',
        bodyJson: {
          ...(props.account.whatsAppAccountId ? { whatsAppAccountId: props.account.whatsAppAccountId } : {}),
          ...(shouldResetAuth ? { resetAuth: true } : {}),
          ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
        }
      });
      toast.success('Linking started.');
      refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const startLink = async () => {
    if (props.account.runningRuntimes > 0) {
      if (await confirmExternalLinkerRuntimeStop('start linking')) {
        await startLinkRequest(true);
      }
      return;
    }
    await startLinkRequest(false);
  };

  const cancelLinking = async () => {
    try {
      await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`, { method: 'DELETE' });
      toast.success('WhatsApp linking canceled.');
      refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    }
  };

  const requestRuntimeRecovery = async (action: WhatsAppAccountRecoveryAction) => {
    const runtime = selectAccountRuntime(props.account.runtimes);
    if (!runtime || runtimeRecoveryAction) {
      return;
    }
    setRuntimeRecoveryAction(action);
    try {
      await api(`/api/v1/runtimes/${encodeURIComponent(runtime.envFile)}/${action}`, { method: 'POST' });
      toast.success(action === 'start' ? 'Bot start requested.' : 'Bot restart requested.');
      refresh();
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setRuntimeRecoveryAction(null);
    }
  };

  const requestPairingCode = async (
    phoneNumber: string,
    sessionActive: boolean
  ): Promise<PairingCodeRequestResult | void> => {
    let stopRunningRuntime = false;
    if (!sessionActive && props.account.runningRuntimes > 0) {
      stopRunningRuntime = await confirmExternalLinkerRuntimeStop('request a pairing code');
      if (!stopRunningRuntime) {
        return { canceled: true };
      }
    }
    const result = await api<WhatsAppSessionLinkState>(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
      method: 'POST',
      bodyJson: {
        phoneNumber,
        waitForResult: false,
        ...(props.account.whatsAppAccountId ? { whatsAppAccountId: props.account.whatsAppAccountId } : {}),
        ...(shouldResetAuth ? { resetAuth: true } : {}),
        ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
      }
    });
    props.linkState.reload();
    const code = result.session.pairingCode?.code;
    if (code) {
      return { code };
    }
    if (providerIsConfirmedLinked(connectionForSession(result.session))) {
      return { linked: true };
    }
    if (result.session.pairingCodePending) {
      return { pending: true };
    }
    throw new Error('WhatsApp did not return a pairing code.');
  };

  const unlinkConnection = () => {
    const externalStopText = props.account.runningRuntimes > 0
      ? ` The ${props.account.runningRuntimes === 1 ? 'running bot' : 'running bots'} for this account will be stopped first because an external unlinker needs exclusive session ownership.`
      : '';
    dialogs.confirm({
      title: 'Unlink the WhatsApp connection?',
      content: `This logs the bot's linked device out of WhatsApp and clears the account WID. The bot cannot reach WhatsApp until it is linked again.${externalStopText}`,
      confirm: {
        label: 'Unlink',
        destructive: true,
        async onPress() {
          try {
            await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/providers/${CONNECTION_PROVIDER_ID}`, {
              method: 'DELETE',
              bodyJson: { confirm: true, stopRunningRuntime: props.account.runningRuntimes > 0 }
            });
            toast.success('Unlink requested.');
            refresh();
          } catch (error) {
            toast.error(errorMessage(error));
          }
        },
      },
    });
  };

  if (props.primary) return <AsyncBoundary state={props.deviceState}>{value => {
    if (!isDeviceAccountView(value)) return <EmptyState title="External primary device" description="Use the account’s primary device to manage its linked devices." />;
    return <PrimaryDeviceAccountPanel sessionId={props.account.whatsAppSessionId} view={value}
      needsLink={connectionLinkForAccount(props.account)?.status !== 'LINKED'} job={deviceJob}
      onJob={next => { setDeviceJob(next); if (!next || finished(next.state)) { props.deviceState.reload(); props.onChanged(); } }}
      onLink={() => void linkThroughDevice()} linking={deviceLinkStarting} reload={props.deviceState.reload} />;
  }}</AsyncBoundary>;
  return (
    <AsyncBoundary state={props.linkState}>
      {(data) => {
        const connection = connectionForSession(data.session);
        const linked = connection.linked || Boolean(connection.userWid);
        const stale = !linked && isStaleLinkSession(data.session);
        const canCancel = data.session?.active && data.session.state !== 'UNLINKING';
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <BindingConfigDriftAlert account={props.account} />
            <AccountRuntimeAlert account={props.account} session={data.session} deviceLinking={deviceLinking} />
            <WhatsAppConnectionPanel
              deviceLink={deviceLink}
              account={props.account}
              session={data}
              provider={connection}
              accountPhoneNumber={props.account.whatsAppAccountPhoneNumber}
              stale={stale}
              canCancel={canCancel}
              runtimeRecoveryAction={runtimeRecoveryAction}
              onCancelLinking={cancelLinking}
              onRefresh={refresh}
              onRuntimeRecovery={requestRuntimeRecovery}
              onStartLink={startLink}
              onUnlink={unlinkConnection}
              onRequestPairingCode={(phoneNumber) => requestPairingCode(phoneNumber, data.session.active)}
            />
            {data.session?.lastError && !stale && !linked ? <Alert tone="error" withIcon title={data.session.lastError} /> : null}
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

/** A runtime's env file and RuntimeBindingConfig row disagree: a platform role may be missing. */
function BindingConfigDriftAlert(props: { account: WhatsAppAccountGroup }): ReactElement | null {
  const drifted = props.account.runtimes.filter((runtime) => runtime.bindingConfigDrift?.keys.length);
  if (!drifted.length) return null;
  return (
    <Alert
      tone="error"
      withIcon
      title="This bot's configuration file and its stored settings disagree."
      detail={drifted.map((runtime) => `${runtime.runtimeBindingDisplayName ?? runtime.runtimeBindingId}: `
        + `${runtime.bindingConfigDrift!.keys.join(', ')}. The bot follows the stored settings while its launcher follows the file, `
        + 'so a role such as login codes or the workspace connector can be missing. Starting it from the console is refused until they agree.').join(' ')}
    />
  );
}

function AccountRuntimeAlert(props: {
  account: WhatsAppAccountGroup;
  session: WhatsAppSessionLinkState['session'];
  deviceLinking?: boolean | undefined;
}): ReactElement | null {
  if (props.deviceLinking) {
    return (
      <Alert
        tone="info"
        withIcon
        title="The primary device is linking this account."
        detail="It enters the pairing code itself: there is nothing to scan. The bot starts again when the account is linked."
      />
    );
  }
  if (props.session.active) {
    return (
      <Alert
        tone="info"
        withIcon
        title="Linking the WhatsApp connection is in progress."
        detail="The bot stays stopped until linking finishes."
      />
    );
  }
  const readiness = accountReadiness(props.account, props.session.lastError);
  if (readiness.ready) {
    return null;
  }
  return (
    <Alert
      tone={props.account.runtimeCount > 0 ? 'warning' : 'info'}
      withIcon
      title={readiness.message}
      detail={readiness.description}
    />
  );
}

/** The primary device holds the account and links its WhatsApp connection: no QR code to scan. */
interface DeviceLink {
  onLink: () => void;
  busy: boolean;
  /** The device is linking now. */
  linking: boolean;
}

/** The account's one WhatsApp connection: its link status, and linking, relinking and unlinking it. */
export function WhatsAppConnectionPanel(props: {
  deviceLink?: DeviceLink | undefined;
  account: WhatsAppAccountGroup;
  session: WhatsAppSessionLinkState;
  provider: WhatsAppSessionProviderLinkState;
  accountPhoneNumber: string | null;
  stale: boolean;
  canCancel: boolean;
  runtimeRecoveryAction: WhatsAppAccountRecoveryAction | null;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onRuntimeRecovery: (action: WhatsAppAccountRecoveryAction) => Promise<void>;
  onStartLink: () => Promise<void>;
  onUnlink: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<PairingCodeRequestResult | void>;
}): ReactElement {
  const linked = providerIsConfirmedLinked(props.provider);
  const providerActive = props.provider.active;
  const providerWid = props.provider.userWid ?? props.session.session.wid;
  const ready = accountWhatsappReady(props.account);
  const selectedRuntime = selectAccountRuntime(props.account.runtimes);
  const recoveryAction = selectedRuntime && !props.session.session.active ? whatsAppAccountRecoveryAction({
    sessionState: props.account.state,
    runtimeCount: props.account.runtimeCount,
    runningRuntimeCount: props.account.runningRuntimes
  }) : null;
  const hasPriorLink = accountHasPriorLinkedIdentity(props.account) || linked || Boolean(providerWid);
  const canStartLink = props.provider.canLink || hasPriorLink;
  const deviceLink = props.deviceLink;
  const statusTone: Tone = linked ? 'ok' : providerActive ? 'info' : props.provider.status === 'logged_out' ? 'critical' : 'warning';
  return (
    <Section
      title="WhatsApp connection"
      description="How the bot reaches WhatsApp: a linked device of the account, like WhatsApp Web."
      actions={<StatusLabel tone={statusTone}>{providerActive ? 'Linking now' : linked ? 'Linked' : sentenceLabel(providerStatusLabel(props.provider.status))}</StatusLabel>}
    >
      <FactList facts={[
        { label: 'Account', value: props.account.displayLabel },
        { label: 'WhatsApp number', value: props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber ?? (linked && providerWid ? `+${providerWid.split('@')[0]?.split(':')[0]}` : 'Not linked') },
        { label: 'Last connected', value: props.session.session.readyAt ? formatWhen(props.session.session.readyAt) : 'Never' },
        { label: 'Last QR code', value: providerActive && props.session.session.lastQrAt ? formatWhen(props.session.session.lastQrAt) : null },
        { label: 'WhatsApp ID', value: null, copy: linked && providerWid ? providerWid : undefined, technical: true },
        { label: 'Session', value: null, copy: props.session.session.whatsAppSessionId, technical: true }
      ]} />
      {props.stale ? (
        <Alert
          tone="warning"
          withIcon
          title="Linking stopped before it finished."
          detail={props.session.session.lastError ?? 'Start linking again to get a fresh QR code.'}
        />
      ) : null}
      {props.provider.status === 'logged_out' && !providerActive ? (
        <Alert
          tone="error"
          withIcon
          title="WhatsApp logged this linked device out."
          detail={props.provider.message ?? (deviceLink
            ? 'Restarting the bot will not reconnect it: link it with the primary device.'
            : 'Restarting the bot will not reconnect it: link the primary device again.')}
        />
      ) : null}
      {linked && !providerActive ? (
        <>
          {ready ? (
            <Alert tone="success" withIcon title="Linked and connected to WhatsApp." />
          ) : (
            <Alert
              tone="info"
              withIcon
              title="The primary device is linked."
              detail={linkedConnectionDescription(props.account, props.session.session.active)}
            />
          )}
          <Space wrap>
            {recoveryAction ? (
              <Button
                variant="primary"
                icon={recoveryAction === 'start' ? <Play size={15} /> : <RotateCw size={15} />}
                busy={props.runtimeRecoveryAction === recoveryAction}
                disabled={props.runtimeRecoveryAction !== null}
                onClick={() => void props.onRuntimeRecovery(recoveryAction)}
              >
                {recoveryAction === 'start' ? 'Start bot' : 'Restart bot'}
              </Button>
            ) : null}
            <Button icon={<ActionIcon name="refresh" />} onClick={props.onRefresh}>Refresh</Button>
            {props.provider.canUnlink ? (
              <Button destructive icon={<ShieldAlert size={15} />} onClick={props.onUnlink}>Unlink</Button>
            ) : null}
          </Space>
        </>
      ) : null}
      {!linked && !providerActive && deviceLink ? (
        <>
          <Space wrap>
            <DeviceLinkButton botOnly primary label="Recover bot connection" onLink={deviceLink.onLink} loading={deviceLink.linking} disabled={deviceLink.busy} />
            <Button icon={<ActionIcon name="refresh" />} onClick={props.onRefresh}>Refresh</Button>
          </Space>
          {canStartLink ? <LinkByHand>
            <BodyParagraph type="secondary">Shows a QR code and a pairing code here for the device that holds the account, when the primary device cannot link it.</BodyParagraph>
            <Button icon={<Play size={15} />} disabled={deviceLink.busy} onClick={() => void props.onStartLink()}>Start linking by hand</Button>
          </LinkByHand> : null}
        </>
      ) : null}
      {!linked && !providerActive && !deviceLink ? (
        <Space wrap>
          {canStartLink ? (
            <Button variant="primary" icon={<Play size={15} />} onClick={() => void props.onStartLink()}>{hasPriorLink ? 'Link the primary device again' : 'Start linking'}</Button>
          ) : null}
          <Button icon={<ActionIcon name="refresh" />} onClick={props.onRefresh}>Refresh</Button>
        </Space>
      ) : null}
      {providerActive && deviceLink?.linking ? (
        <Alert tone="info" withIcon title="The primary device is entering the pairing code." detail="Nothing to scan: the connection shows as linked when WhatsApp has logged it in." />
      ) : null}
      {providerActive && !deviceLink?.linking ? (
        <ActiveLinkingPanel
          title="Link the primary device"
          provider={props.provider}
          qrCode={forConnection(props.session.session.qrCode)}
          pairingCode={forConnection(props.session.session.pairingCode)}
          pairingCodePending={props.session.session.pairingCodePending}
          stale={props.stale}
          canCancel={props.canCancel}
          qrEmptyDescription="Waiting for WhatsApp to send a QR code"
          successMessage="Pairing code received."
          error={props.session.session.lastError}
          phoneNumber={props.accountPhoneNumber}
          onCancelLinking={props.onCancelLinking}
          onRefresh={props.onRefresh}
          onRequestPairingCode={props.onRequestPairingCode}
        />
      ) : null}
    </Section>
  );
}

function sentenceLabel(value: string): string {
  const text = value.replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1).toLowerCase() : text;
}

/** The QR-code and pairing-code path, folded away while the primary device can link the account. */
function LinkByHand(props: { children: ReactNode }): ReactElement {
  return <Accordion flat size="small" className="link-by-hand"
    sections={[{ key: 'manual', label: 'Link by hand (QR code or pairing code)', children: props.children }]} />;
}

function ActiveLinkingPanel(props: {
  title: string;
  provider: WhatsAppSessionProviderLinkState;
  qrCode?: WhatsAppQrCodeView | null | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  pairingCodePending?: boolean | undefined;
  stale?: boolean | undefined;
  canCancel: boolean;
  qrEmptyDescription: string;
  successMessage: string;
  error?: string | null | undefined;
  phoneNumber: string | null;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<PairingCodeRequestResult | void>;
}): ReactElement {
  return (
    <div className="active-linking">
      <div className="active-linking-qr">
        <div className="provider-link-qr">
          {props.qrCode?.matrix?.length && !props.stale
            ? <QrMatrixCanvas matrix={props.qrCode.matrix} />
            : <Empty compact description={props.qrEmptyDescription} />}
        </div>
      </div>
      <div className="active-linking-steps">
        <h4>{props.title}</h4>
        <ol>
          <li>On the primary device, open WhatsApp → Settings → Linked devices.</li>
          <li>Tap <strong>Link a device</strong> and scan this QR code.</li>
          <li>Or choose to link with a number instead, and type the pairing code below.</li>
        </ol>
        <PairingCodeRequestForm
          id={`active:${props.provider.providerId}`}
          pairingCode={props.pairingCode}
          pending={props.pairingCodePending}
          successMessage={props.successMessage}
          phoneNumber={props.phoneNumber}
          disabled={!props.provider.canRequestPairingCode}
          onRequestPairingCode={props.onRequestPairingCode}
        />
        {props.error ? <Alert tone="error" withIcon title="The pairing code could not be requested" detail={props.error} /> : null}
        <Space wrap>
          {props.canCancel ? (
            <Button icon={<Square size={15} />} onClick={() => void props.onCancelLinking()}>Cancel linking</Button>
          ) : null}
          <Button icon={<ActionIcon name="refresh" />} onClick={props.onRefresh}>Refresh</Button>
        </Space>
      </div>
    </div>
  );
}

/**
 * The WhatsApp connection's entry in a link state. The server lists only it; an entry of any other provider, from
 * before, is never shown, and a session without one is read from its WhatsApp ID.
 */
export function connectionForSession(session: WhatsAppSessionLinkState['session']): WhatsAppSessionProviderLinkState {
  const listed = session.providers?.find((provider) => provider.providerId === CONNECTION_PROVIDER_ID);
  if (listed) return listed;
  const linked = Boolean(session.wid);
  return {
    providerId: CONNECTION_PROVIDER_ID,
    status: linked ? 'linked' : 'unlinked',
    linked,
    active: session.active,
    canLink: !linked,
    canRequestPairingCode: true,
    canUnlink: linked,
    ...(session.wid ? { userWid: session.wid } : {}),
    message: linked ? 'The WhatsApp connection is linked.' : 'The WhatsApp connection is not linked.'
  };
}

/** A QR or pairing code of the WhatsApp connection; one another provider left behind is not shown. */
function forConnection<T extends { providerId?: string | undefined }>(code: T | null | undefined): T | null | undefined {
  if (!code) {
    return code;
  }
  return (code.providerId ?? CONNECTION_PROVIDER_ID) === CONNECTION_PROVIDER_ID ? code : null;
}

function providerIsConfirmedLinked(provider: WhatsAppSessionProviderLinkState): boolean {
  return provider.status === 'linked' && (provider.linked || Boolean(provider.userWid));
}

interface WhatsAppQrCodeView {
  value?: string | undefined;
  providerId?: string | undefined;
  receivedAt?: string | undefined;
  matrix?: string[] | undefined;
}

interface WhatsAppPairingCodeView {
  code?: string | undefined;
  providerId?: string | undefined;
  receivedAt?: string | undefined;
  expiresAt?: string | undefined;
}

function PairingCodeRequestForm(props: {
  id: string;
  disabled?: boolean | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  pending?: boolean | undefined;
  phoneNumber?: string | null | undefined;
  successMessage: string;
  onRequestPairingCode: (phoneNumber: string) => Promise<PairingCodeRequestResult | void>;
}): ReactElement {
  const { toast } = useFeedback();
  const [phoneNumber, setPhoneNumber] = useState(props.phoneNumber ?? '');
  const [requestedCode, setRequestedCode] = useState('');
  const [requesting, setRequesting] = useState(false);
  useEffect(() => {
    setRequestedCode('');
    setPhoneNumber(props.phoneNumber ?? '');
  }, [props.id, props.phoneNumber]);
  const requestPairingCode = async () => {
    setRequesting(true);
    try {
      const result = await props.onRequestPairingCode(phoneNumber);
      if (result?.canceled) {
        return;
      }
      if (result?.pending) {
        toast.info('Pairing code request accepted. The code will appear here automatically.');
        return;
      }
      if (result?.linked) {
        toast.success('Linked; no pairing code was needed.');
        return;
      }
      setRequestedCode(result?.code ?? '');
      toast.success(props.successMessage);
    } catch (error) {
      toast.error(errorMessage(error));
    } finally {
      setRequesting(false);
    }
  };
  const visibleCode = requestedCode || props.pairingCode?.code || '';
  return (
    <Space direction="vertical" className="full-width">
      <div className="pairing-code-request-row">
        <Input
          value={phoneNumber}
          onChange={(event) => setPhoneNumber(event.target.value)}
          placeholder="WhatsApp number with country code"
          disabled={Boolean(props.disabled) || Boolean(props.phoneNumber)}
        />
        <Button
          icon={<ActionIcon name="refresh" />}
          onClick={() => void requestPairingCode()}
          busy={requesting || Boolean(props.pending)}
          disabled={requesting || props.pending || props.disabled || !phoneNumber.trim()}
        >
          Get pairing code
        </Button>
      </div>
      <div className={`pairing-code-display ${visibleCode ? '' : 'empty'}`} aria-live="polite">
        <span className="pairing-code-label">Pairing code</span>
        <span className="pairing-code-value">{visibleCode || 'Request a code'}</span>
        {props.pairingCode?.expiresAt ? <span className="pairing-code-meta">Expires {formatWhen(props.pairingCode.expiresAt)}</span> : null}
      </div>
    </Space>
  );
}

function providerStatusLabel(status: WhatsAppSessionProviderLinkState['status']): string {
  if (status === 'logged_out') {
    return 'logged out';
  }
  return status;
}

const QR_QUIET_ZONE_MODULES = 4;
const QR_TARGET_SIZE_PX = 360;

function QrMatrixCanvas(props: { matrix: string[] }): ReactElement | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !props.matrix.length) return;
    const moduleCount = props.matrix.length;
    const totalModules = moduleCount + (QR_QUIET_ZONE_MODULES * 2);
    const cellSize = Math.max(5, Math.floor(QR_TARGET_SIZE_PX / totalModules));
    const canvasSize = totalModules * cellSize;
    canvas.width = canvasSize;
    canvas.height = canvasSize;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    props.matrix.forEach((row, y) => {
      [...row].forEach((cell, x) => {
        if (cell !== ' ' && cell !== '0') {
          context.fillRect(
            (x + QR_QUIET_ZONE_MODULES) * cellSize,
            (y + QR_QUIET_ZONE_MODULES) * cellSize,
            cellSize,
            cellSize
          );
        }
      });
    });
  }, [props.matrix]);
  if (!props.matrix.length) return null;
  return <canvas ref={canvasRef} className="qr-canvas" aria-label="WhatsApp QR code" />;
}

function isStaleLinkSession(session: WhatsAppSessionLinkState['session']): boolean {
  if (!session || session.active) return false;
  return ['STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'UNLINKING', 'DISCONNECTED'].includes(session.state);
}
