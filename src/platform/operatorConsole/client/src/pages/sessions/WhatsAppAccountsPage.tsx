import {CloudConnectionPanel,appTypeLabel} from './CloudConnectionPanel';
import { PrimaryDeviceConnect } from './PrimaryDeviceConnect';
import { DeviceLinkButton, PrimaryDeviceAccountPanel, startDeviceLink, useDeviceAccountPolling } from './PrimaryDeviceAccountPanel';
import { DEVICE_LINKED_PROVIDERS, finished, isDeviceAccountView, PRIMARY_DEVICE_API, type OnboardingView } from '../primaryDevice/primaryDeviceModel';
import { NativeActionsPanel } from '../whatsapp/NativeActionsPanel';
import { SyncChatsAndContacts } from '../whatsapp/SyncChatsAndContacts';
import { useAccountContext } from '../../app/AccountContext';
import { AccountAvatar } from '../../components/AccountAvatar';
import { navIcon } from '../../components/NavigationIcon';
import { selectAccountRuntime, accountWhatsappReady, accountHasPriorLinkedIdentity, accountReadiness, linkedPrimaryProviderDescription, type WhatsAppAccountGroup } from './accountModel';
import type { ReactElement, ReactNode } from 'react';
import { useEffect, useRef, useState } from 'react';
import { App, Alert, Avatar, Button, Collapse, Empty, Input, Select, Space, Typography } from 'antd';
import { Link2, Play, RefreshCw, RotateCw, ShieldAlert, Smartphone, Square, Trash2 } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import {
  DangerRow, DangerZone, DetailBody, DetailHeader, EmptyState, EntityRow, FactList, Section, SettingRow,
  StatusLabel, formatWhen, type Tone
} from '../../components/modern';
import { AccountRuntimePanel } from '../runtime/ContainerRuntimePage';
import { WhatsAppWebPanel } from '../whatsappWeb/WhatsAppWebPage';
import type {
  WhatsAppSessionSummary,
  AccountRuntimeState,
  LinkableTransportProviderId,
  TransportProviderMetadata,
  WhatsAppProviderLinkSummary,
  WhatsAppSessionProviderLinkState,
  WhatsAppSessionLinkState
} from '../../types';
import { api, errorMessage } from '../../api/client';
import {
  whatsAppAccountOperationalState,
  whatsAppAccountRecoveryAction,
  type WhatsAppAccountRecoveryAction
} from './whatsAppAccountState';


interface PairingCodeRequestResult {
  code?: string | undefined;
  pending?: boolean | undefined;
  canceled?: boolean | undefined;
  linked?: boolean | undefined;
}

type SocketTransportProviderId = string;

const DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID = 'whatsmeow';
const TRANSPORT_LIFECYCLE_METHOD_NAMES = new Set(['start', 'stop']);

export function WhatsAppAccountsProvidersPage(props: RoutedPageProps): ReactElement {
  return (
    <div className="m-page whatsapp-accounts-providers-page">
      <WhatsAppAccountsWorkspace {...props} />
    </div>
  );
}

type AccountTab = 'connection' | 'web';

function accountTone(account: WhatsAppAccountGroup): { tone: Tone; label: string } {
  const primary = primaryLinkForAccount(account);
  if (primary && (primary.status === 'MISMATCHED' || primary.status === 'ERROR')) return { tone: 'critical', label: 'Needs attention' };
  if (!account.whatsAppAccountWid && !account.wid) return { tone: 'warning', label: 'Not linked' };
  const state = whatsAppAccountOperationalState({ sessionState: account.state, runtimeCount: account.runtimeCount, runningRuntimeCount: account.runningRuntimes });
  if (state === 'ready') return { tone: 'ok', label: 'Connected' };
  if (state === 'runtime_stopped') return { tone: 'critical', label: 'Bot stopped' };
  if (state === 'runtime_missing') return { tone: 'warning', label: 'No bot' };
  return { tone: 'warning', label: 'Not connected' };
}

function primaryLinkForAccount(account: WhatsAppAccountGroup): WhatsAppProviderLinkSummary | undefined {
  const links = account.providerLinks ?? [];
  const configured = primaryProviderIdForAccount(account);
  return links.find((link) => link.providerId === configured)
    ?? links.find((link) => link.role === 'primary' && link.status === 'LINKED')
    ?? links.find((link) => link.role === 'primary');
}

function WhatsAppAccountsWorkspace(props: RoutedPageProps): ReactElement {
  const context = useAccountContext();
  const [params, setParams] = useSearchParams();
  const runtimePage = props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'containerRuntime');
  const tabs = (context.settingsPage?.accountNavigation?.tabs ?? []).map(tab => ({ ...tab, icon: navIcon(tab.icon) }));
  const tab: AccountTab = params.get('tab') === 'web' ? 'web' : 'connection';
  useEffect(() => {
    if (params.get('tab') !== 'runtime') return;
    const next = new URLSearchParams(params); next.set('tab', 'connection'); setParams(next, { replace: true });
  }, [params, setParams]);
  const account = context.selectedAccount;
  return <AsyncBoundary state={context.state}>
    {data => account ? <div className={`account-settings-workspace ${tab === 'web' ? 'whatsapp-web-workspace' : ''}`}>
      <AccountDetail key={account.id} account={account} tab={tab} tabs={tabs}
        onTab={nextTab => { const next = new URLSearchParams(params); next.set('tab', nextTab); setParams(next); }}
        transportProviders={data.transportProviders ?? defaultTransportProviders()}
        runtimeApiPath={runtimePage?.apiPath ?? '/api/v1/container-runtime'} routed={props}
        onChanged={context.refresh} onDeleted={() => { setParams({}); context.refresh(); }} />
    </div> : <EmptyState icon={<Smartphone size={22} />} title={context.accounts.length ? 'Choose an account' : 'Connect your WhatsApp account'}
      description="Use Accounts in the sidebar to connect a primary device or open its settings." />}
  </AsyncBoundary>;
}

function AccountDetail(props: {
  account: WhatsAppAccountGroup;
  tab: AccountTab;
  tabs: Array<{ id: AccountTab; label: string; icon: ReactNode }>;
  onTab: (tab: AccountTab) => void;
  onBack?: (() => void) | undefined;
  transportProviders: TransportProviderMetadata[];
  runtimeApiPath: string;
  routed: RoutedPageProps;
  onChanged: () => void;
  onDeleted: () => void;
}): ReactElement {
  const [webToolbarTarget, setWebToolbarTarget] = useState<HTMLDivElement | null>(null);
  const status = accountTone(props.account);
  const runtime = selectAccountRuntime(props.account.runtimes);
  return <>
    <DetailHeader
      onBack={props.onBack}
      backLabel="Back to accounts"
      leading={<AccountAvatar name={props.account.displayLabel} src={props.account.profilePictureUrl} size={40} />}
      title={props.account.displayLabel}
      subtitle={<><StatusLabel tone={status.tone}>{status.label}</StatusLabel><span>{appTypeLabel(props.account.appType)}</span><span>{props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber ?? ''}</span></>}
      tabs={props.tabs}
      activeTab={props.tab}
      onTab={(id) => props.onTab(id as AccountTab)}
      actions={props.tab === 'web' ? <div className="account-viewer-tools" ref={setWebToolbarTarget} /> : undefined}
    />
    <DetailBody>
      {props.tab === 'connection' ? <>
        {runtime?.runtimeBindingId ? <SyncChatsAndContacts runtimeBindingId={runtime.runtimeBindingId} onSynced={props.onChanged} /> : null}
        {props.account.whatsAppAccountId ? <AccountRuntimePanel apiPath={props.runtimeApiPath} whatsAppAccountId={props.account.whatsAppAccountId}
          runtimeBindingId={runtime?.runtimeBindingId} refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} runtimeContext={props.routed.runtimeContext} /> : null}
        {runtime?.runtimeBindingId ? <><CloudConnectionPanel key={runtime.runtimeBindingId} binding={runtime.runtimeBindingId} onChanged={props.onChanged}/><NativeActionsPanel runtimeBindingId={runtime.runtimeBindingId} /></> : null}
        <SessionWorkspace
          account={props.account}
          transportProviders={props.transportProviders}
          onChanged={props.onChanged}
          refreshKey={props.routed.refreshKey}
          onAuthLost={props.routed.onAuthLost}
        />
        {props.account.whatsAppAccountId ? <DangerZone>
          <DangerRow title="Delete this account" description="Removes the account, its device links and its bot from WABP. The primary device keeps WhatsApp." action={<DeleteAccountButton account={props.account} onDeleted={props.onDeleted} />} />
        </DangerZone> : null}
      </> : null}
      {props.tab === 'web' ? <WhatsAppWebPanel runtimeBindingId={runtime?.runtimeBindingId} whatsAppSessionId={props.account.whatsAppSessionId} label={props.account.displayLabel}
        refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} toolbarHost={webToolbarTarget} /> : null}
    </DetailBody>
  </>;
}

export function LinkPrimaryProviderForm(props: {
  transportProviders: TransportProviderMetadata[];
  onStarted: (sessionId: string) => void;
}): ReactElement {
  // With a primary device the number is enough; the manual form stays for QR codes and installs without one.
  return <PrimaryDeviceConnect manualLink={<ManualLinkForm {...props} />} onOpenAccount={props.onStarted} />;
}

function ManualLinkForm(props: {
  transportProviders: TransportProviderMetadata[];
  onStarted: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const transportProviders = props.transportProviders.length ? props.transportProviders : defaultTransportProviders();
  const [primaryProviderId, setPrimaryProviderId] = useState(DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [starting, setStarting] = useState(false);
  return (
    <div className="link-account-form">
      <Typography.Paragraph type="secondary">Give the bot its own WhatsApp account by linking its primary device, the same way you link WhatsApp Web. After you start, a QR code and a pairing code appear on the account's Transport Providers tab.</Typography.Paragraph>
      <SettingRow label="WhatsApp number" help="With country code. Needed for a pairing code; leave empty to scan a QR code instead." stacked>
        <Input value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+351 912 345 678" inputMode="tel" aria-label="WhatsApp number" />
      </SettingRow>
      <SettingRow label="Connection method" help="How the bot talks to WhatsApp. Keep the default unless told otherwise." stacked>
        <Select
          className="full-width"
          showSearch
          optionFilterProp="label"
          value={primaryProviderId}
          options={primaryProviderOptions(transportProviders, primaryProviderId)}
          onChange={setPrimaryProviderId}
          aria-label="Connection method"
        />
      </SettingRow>
      <Button
        type="primary"
        block
        icon={<Play size={15} />}
        loading={starting}
        onClick={async () => {
          setStarting(true);
          try {
            const linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
              method: 'POST',
              bodyJson: {
                primaryProviderId,
                ...(phoneNumber.trim() ? { phoneNumber: phoneNumber.trim() } : {})
              }
            });
            message.success('Linking started. Finish connecting on the primary device.');
            props.onStarted(linked.session.whatsAppSessionId);
          } catch (error) {
            message.error(errorMessage(error));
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
  const { message, modal } = App.useApp();
  const deleteAccount = () => {
    if (!props.account.whatsAppAccountId) {
      return;
    }
    const label = props.account.displayLabel;
    modal.confirm({
      title: `Delete ${label}?`,
      content: props.account.runningRuntimes > 0
        ? `The running bot for ${label} is stopped first. Its device links and settings are removed from WABP.`
        : `This removes ${label}, its device links and its bot from WABP.`,
      okText: 'Delete account',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(props.account.whatsAppAccountId ?? '')}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, stopRunningRuntime: props.account.runningRuntimes > 0 }
          });
          message.success('WhatsApp account deleted.');
          props.onDeleted();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return <Button danger icon={<Trash2 size={14} />} onClick={deleteAccount}>Delete account</Button>;
}

function SessionWorkspace(props: {
  account: WhatsAppAccountGroup;
  transportProviders: TransportProviderMetadata[];
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const linkState = useOptionalPageData<WhatsAppSessionLinkState>(
    `/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`,
    props.refreshKey,
    props.onAuthLost
  );
  const deviceState = useOptionalPageData<unknown>(
    `${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.account.whatsAppSessionId)}`,
    props.refreshKey,
    props.onAuthLost
  );
  return (
    <SessionLinkingPanel
      account={props.account}
      transportProviders={props.transportProviders}
      linkState={linkState}
      deviceState={deviceState}
      refreshKey={props.refreshKey}
      onAuthLost={props.onAuthLost}
      onChanged={props.onChanged}
    />
  );
}

function SessionLinkingPanel(props: {
  account: WhatsAppAccountGroup;
  transportProviders: TransportProviderMetadata[];
  linkState: AsyncState<WhatsAppSessionLinkState>;
  /** The primary device's record of the account; anything but a device answer means "no primary device". */
  deviceState: AsyncState<unknown>;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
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
      setDeviceJob(await startDeviceLink(props.account.whatsAppSessionId));
      props.linkState.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setDeviceLinkStarting(false);
    }
  };
  const deviceLink = deviceHolds ? {
    onLink: () => void linkThroughDevice(),
    busy: deviceLinkStarting || deviceLinking || Boolean(device?.busyWith) || device?.linkedDevices?.state === 'checking',
    linking: deviceLinking
  } : undefined;
  const accountPrimaryProviderId = primaryProviderIdForAccount(props.account);
  const [primaryProviderDraft, setPrimaryProviderDraft] = useState(accountPrimaryProviderId);
  const [runtimeRecoveryAction, setRuntimeRecoveryAction] = useState<WhatsAppAccountRecoveryAction | null>(null);

  useEffect(() => {
    const active = props.linkState.data?.session?.active;
    const intervalMs = active ? 2500 : props.account.runningRuntimes > 0 ? 5000 : null;
    if (!intervalMs) return;
    const timer = window.setInterval(() => props.linkState.reload(), intervalMs);
    return () => window.clearInterval(timer);
  }, [props.account.runningRuntimes, props.linkState, props.linkState.data?.session?.active]);

  useEffect(() => {
    setPrimaryProviderDraft(accountPrimaryProviderId);
  }, [props.account.whatsAppSessionId, accountPrimaryProviderId]);

  const refresh = () => {
    props.linkState.reload();
    props.onChanged();
  };

  const primaryProviderId = normalizeProviderId(primaryProviderDraft, accountPrimaryProviderId);
  const primaryProviderLabel = transportProviderLabel(primaryProviderId, props.transportProviders);
  const isPrimaryProvider = (providerId: LinkableTransportProviderId) => providerId === primaryProviderId;
  const primaryProvider = props.linkState.data?.session.providers?.find((provider) => provider.providerId === primaryProviderId);
  const hasPriorPrimaryLink = accountHasPriorLinkedIdentity(props.account) || (
    primaryProvider ? providerIsConfirmedLinked(primaryProvider) : false
  );
  const primaryProviderConfirmedLinked = primaryProvider
    ? providerIsConfirmedLinked(primaryProvider)
    : Boolean(props.linkState.data?.session.wid);
  const shouldResetPrimaryAuth = (providerId: LinkableTransportProviderId) => (
    isPrimaryProvider(providerId) &&
    hasPriorPrimaryLink &&
    !primaryProviderConfirmedLinked
  );

  const confirmExternalLinkerRuntimeStop = (providerId: LinkableTransportProviderId, action: string): Promise<boolean> => new Promise((resolve) => {
    const reason = isPrimaryProvider(providerId)
      ? 'Primary account linking starts a separate linker process that owns the WhatsApp credentials until login completes.'
      : `${transportProviderLabel(providerId, props.transportProviders)} setup starts a separate secondary provider client until login completes.`;
    const botText = props.account.runningRuntimes === 1 ? 'running bot' : 'running bots';
    modal.confirm({
      title: `Stop ${botText} for ${action}?`,
      content: `${reason} The ${botText} for this account will be stopped first.`,
      okText: `Stop and ${action}`,
      okButtonProps: { danger: true },
      onOk: () => resolve(true),
      onCancel: () => resolve(false)
    });
  });

  const startProviderLinkRequest = async (providerId: LinkableTransportProviderId, stopRunningRuntime: boolean) => {
    try {
      await api('/api/v1/whatsapp-sessions/' + encodeURIComponent(props.account.whatsAppSessionId) + '/link', {
        method: 'POST',
        bodyJson: {
          providerId,
          primaryProviderId,
          ...(props.account.whatsAppAccountId ? { whatsAppAccountId: props.account.whatsAppAccountId } : {}),
          ...(shouldResetPrimaryAuth(providerId) ? { resetAuth: true } : {}),
          ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
        }
      });
      message.success(`${transportProviderLabel(providerId, props.transportProviders)} link started.`);
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const startProviderLink = async (providerId: LinkableTransportProviderId) => {
    if (props.account.runningRuntimes > 0) {
      if (await confirmExternalLinkerRuntimeStop(providerId, 'start linking')) {
        await startProviderLinkRequest(providerId, true);
      }
      return;
    }
    await startProviderLinkRequest(providerId, false);
  };

  const cancelLinking = async () => {
    try {
      await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`, { method: 'DELETE' });
      message.success('WhatsApp linking canceled.');
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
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
      message.success(action === 'start' ? 'Bot start requested.' : 'Bot restart requested.');
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setRuntimeRecoveryAction(null);
    }
  };

  const requestProviderPairingCode = async (
    providerId: LinkableTransportProviderId,
    phoneNumber: string,
    sessionActive: boolean
  ): Promise<PairingCodeRequestResult | void> => {
    let stopRunningRuntime = false;
    if (!sessionActive && props.account.runningRuntimes > 0) {
      stopRunningRuntime = await confirmExternalLinkerRuntimeStop(providerId, 'request a pairing code');
      if (!stopRunningRuntime) {
        return { canceled: true };
      }
    }
    const result = await api<WhatsAppSessionLinkState>(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
      method: 'POST',
      bodyJson: {
        providerId,
        primaryProviderId,
        phoneNumber,
        waitForResult: false,
        ...(props.account.whatsAppAccountId ? { whatsAppAccountId: props.account.whatsAppAccountId } : {}),
        ...(shouldResetPrimaryAuth(providerId) ? { resetAuth: true } : {}),
        ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
      }
    });
    props.linkState.reload();
    const code = result.session.pairingCode?.code;
    if (code) {
      return { code };
    }
    const provider = result.session.providers?.find((entry) => entry.providerId === providerId);
    if (provider && providerIsConfirmedLinked(provider)) {
      return { linked: true };
    }
    if (result.session.pairingCodePending) {
      return { pending: true };
    }
    throw new Error(`${transportProviderLabel(providerId, props.transportProviders)} did not return a pairing code.`);
  };

  const unlinkProvider = (providerId: LinkableTransportProviderId) => {
    const providerLabel = transportProviderLabel(providerId, props.transportProviders);
    const isPrimary = isPrimaryProvider(providerId);
    const externalStopText = props.account.runningRuntimes > 0
      ? ` The ${props.account.runningRuntimes === 1 ? 'running bot' : 'running bots'} for this account will be stopped first because an external unlinker needs exclusive session ownership.`
      : '';
    modal.confirm({
      title: `Unlink ${providerLabel}?`,
      content: isPrimary
        ? `This logs out the primary ${providerLabel} transport and clears the account WID.${externalStopText}`
        : `This logs out only the ${providerLabel} secondary provider. The primary ${primaryProviderLabel} transport remains linked.${externalStopText}`,
      okText: `Unlink ${providerLabel}`,
      okButtonProps: { danger: true },
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/providers/${providerId}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, primaryProviderId, stopRunningRuntime: props.account.runningRuntimes > 0 }
          });
          message.success(`${providerLabel} unlink requested.`);
          refresh();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <AsyncBoundary state={props.linkState}>
      {(data) => {
        const providers = providerLinkRows(
          data.session,
          primaryProviderId,
          props.transportProviders
        );
        const primaryProvider = providers.find((provider) => provider.providerId === primaryProviderId) ??
          decorateProviderRole(primaryProviderFallback(data.session, primaryProviderId, props.transportProviders), primaryProviderId, props.transportProviders);
        const additionalProviders = providers.filter((provider) => (
          provider.providerId !== primaryProvider.providerId &&
          Boolean(provider.effectiveFeatures?.length)
        ));
        const linked = primaryProvider.linked || Boolean(primaryProvider.userWid);
        const staleSession = isStaleLinkSession(data.session);
        const stale = !linked && staleSession;
        const canCancel = data.session?.active && data.session.state !== 'UNLINKING';
        const needsLink = [primaryProvider, ...additionalProviders].some((provider) => DEVICE_LINKED_PROVIDERS.includes(provider.providerId)
          && !providerIsConfirmedLinked(provider) && provider.status !== 'on_demand');
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <BindingConfigDriftAlert account={props.account} />
            <AccountRuntimeAlert account={props.account} session={data.session} deviceLinking={deviceLinking} />
            {device ? <PrimaryDeviceAccountPanel
              sessionId={props.account.whatsAppSessionId}
              view={device}
              needsLink={needsLink}
              job={deviceJob}
              onJob={(job) => { setDeviceJob(job); if (!job || finished(job.state)) refresh(); }}
              onLink={() => void linkThroughDevice()}
              linking={deviceLinkStarting}
              reload={props.deviceState.reload}
            /> : null}
            <PrimaryWhatsAppLinkPanel
              deviceLink={deviceLink}
              account={props.account}
              session={data}
              provider={primaryProvider}
              primaryProviderId={primaryProviderId}
              transportProviders={props.transportProviders}
              accountPhoneNumber={props.account.whatsAppAccountPhoneNumber}
              stale={stale}
              canCancel={canCancel}
              runtimeRecoveryAction={runtimeRecoveryAction}
              onPrimaryProviderChange={(providerId) => setPrimaryProviderDraft(normalizeProviderId(providerId))}
              onCancelLinking={cancelLinking}
              onRefresh={refresh}
              onRuntimeRecovery={requestRuntimeRecovery}
              onStartLink={() => startProviderLink(primaryProvider.providerId)}
              onUnlinkProvider={() => unlinkProvider(primaryProvider.providerId)}
              onRequestPairingCode={(phoneNumber) => requestProviderPairingCode(primaryProvider.providerId, phoneNumber, data.session.active)}
            />
            {linked && additionalProviders.length ? (
              <AdditionalProvidersPanel
                deviceLink={deviceLink}
                session={data}
                providers={additionalProviders}
                transportProviders={props.transportProviders}
                accountPhoneNumber={props.account.whatsAppAccountPhoneNumber}
                stale={staleSession}
                canCancel={canCancel}
                onCancelLinking={cancelLinking}
                onRefresh={refresh}
                onStartLink={startProviderLink}
                onUnlinkProvider={unlinkProvider}
                onRequestPairingCode={(providerId, phoneNumber) => requestProviderPairingCode(providerId, phoneNumber, data.session.active)}
              />
            ) : null}
            {data.session?.lastError && !stale && !linked ? <Alert type="error" showIcon message={data.session.lastError} /> : null}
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
      type="error"
      showIcon
      message="This bot's configuration file and its stored settings disagree."
      description={drifted.map((runtime) => `${runtime.runtimeBindingDisplayName ?? runtime.runtimeBindingId}: `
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
        type="info"
        showIcon
        message="The primary device is linking this account."
        description="It enters each pairing code itself: there is nothing to scan. The bot starts again when the links are made."
      />
    );
  }
  if (props.session.active) {
    return (
      <Alert
        type="info"
        showIcon
        message="WhatsApp provider setup is in progress."
        description="The bot remains stopped until provider setup finishes."
      />
    );
  }
  const readiness = accountReadiness(props.account, props.session.lastError);
  if (readiness.ready) {
    return null;
  }
  return (
    <Alert
      type={props.account.runtimeCount > 0 ? 'warning' : 'info'}
      showIcon
      message={readiness.message}
      description={readiness.description}
    />
  );
}

/** The primary device holds the account and links its connections: no QR code to scan. */
interface DeviceLink {
  onLink: () => void;
  busy: boolean;
  /** The device is linking now. */
  linking: boolean;
}

function PrimaryWhatsAppLinkPanel(props: {
  deviceLink?: DeviceLink | undefined;
  account: WhatsAppAccountGroup;
  session: WhatsAppSessionLinkState;
  provider: WhatsAppSessionProviderLinkState;
  primaryProviderId: string;
  transportProviders: TransportProviderMetadata[];
  accountPhoneNumber: string | null;
  stale: boolean;
  canCancel: boolean;
  runtimeRecoveryAction: WhatsAppAccountRecoveryAction | null;
  onPrimaryProviderChange: (providerId: string) => void;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onRuntimeRecovery: (action: WhatsAppAccountRecoveryAction) => Promise<void>;
  onStartLink: () => Promise<void>;
  onUnlinkProvider: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<PairingCodeRequestResult | void>;
}): ReactElement {
  const linked = providerIsConfirmedLinked(props.provider);
  const providerActive = props.provider.active;
  const providerWid = props.provider.userWid ?? props.session.session.wid;
  const providerLabel = transportProviderLabel(props.provider.providerId, props.transportProviders);
  const ready = accountWhatsappReady(props.account);
  const selectedRuntime = selectAccountRuntime(props.account.runtimes);
  const recoveryAction = selectedRuntime && !props.session.session.active ? whatsAppAccountRecoveryAction({
    sessionState: props.account.state,
    runtimeCount: props.account.runtimeCount,
    runningRuntimeCount: props.account.runningRuntimes
  }) : null;
  const hasPriorPrimaryLink = accountHasPriorLinkedIdentity(props.account) || linked || Boolean(providerWid);
  const canStartPrimaryLink = props.provider.canLink || hasPriorPrimaryLink;
  const deviceLink = DEVICE_LINKED_PROVIDERS.includes(props.provider.providerId) ? props.deviceLink : undefined;
  const statusTone: Tone = linked ? 'ok' : providerActive ? 'info' : props.provider.status === 'mismatched' || props.provider.status === 'error' || props.provider.status === 'logged_out' ? 'critical' : 'warning';
  return (
    <Section
      title="Main connection"
      description="The connection the bot runs on: a linked device of the account, like WhatsApp Web."
      actions={<StatusLabel tone={statusTone}>{providerActive ? 'Linking now' : linked ? 'Linked' : sentenceLabel(providerStatusLabel(props.provider.status))}</StatusLabel>}
    >
      <FactList facts={[
        { label: 'Account', value: props.account.displayLabel },
        { label: 'WhatsApp number', value: props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber ?? (linked && providerWid ? `+${providerWid.split('@')[0]?.split(':')[0]}` : 'Not linked') },
        { label: 'Last connected', value: props.session.session.readyAt ? formatWhen(props.session.session.readyAt) : 'Never' },
        { label: 'Last QR code', value: providerActive && props.session.session.lastQrAt ? formatWhen(props.session.session.lastQrAt) : null },
        { label: 'WhatsApp ID', value: null, copy: linked && providerWid ? providerWid : undefined, technical: true },
        { label: 'Connection method', value: providerLabel, technical: true },
        { label: 'Session', value: null, copy: props.session.session.whatsAppSessionId, technical: true }
      ]} />
      <SettingRow label="Connection method" help="How the bot talks to WhatsApp. Changing it needs the primary device to be linked again.">
        <Select
          showSearch
          optionFilterProp="label"
          value={props.primaryProviderId}
          options={primaryProviderOptions(props.transportProviders, props.primaryProviderId)}
          onChange={props.onPrimaryProviderChange}
          aria-label="Connection method"
        />
      </SettingRow>
      {props.stale ? (
        <Alert
          type="warning"
          showIcon
          message="Linking stopped before it finished."
          description={props.session.session.lastError ?? 'Start linking again to get a fresh QR code.'}
        />
      ) : null}
      {props.provider.status === 'logged_out' && !providerActive ? (
        <Alert
          type="error"
          showIcon
          message="WhatsApp logged this linked device out."
          description={props.provider.message ?? (deviceLink
            ? 'Restarting the bot will not reconnect it: link it with the primary device.'
            : 'Restarting the bot will not reconnect it: link the primary device again.')}
        />
      ) : null}
      {props.provider.status === 'saved_credentials' && !linked ? (
        <Alert
          type="warning"
          showIcon
          message="Saved sign-in found, but the connection is not confirmed."
          description="Request a new pairing code to replace the old sign-in."
        />
      ) : null}
      {linked && !providerActive ? (
        <>
          {ready ? (
            <Alert type="success" showIcon message="Linked and connected to WhatsApp." />
          ) : (
            <Alert
              type="info"
              showIcon
              message="The primary device is linked."
              description={linkedPrimaryProviderDescription(props.account, props.session.session.active)}
            />
          )}
          <Space wrap>
            {recoveryAction ? (
              <Button
                type="primary"
                icon={recoveryAction === 'start' ? <Play size={15} /> : <RotateCw size={15} />}
                loading={props.runtimeRecoveryAction === recoveryAction}
                disabled={props.runtimeRecoveryAction !== null}
                onClick={() => void props.onRuntimeRecovery(recoveryAction)}
              >
                {recoveryAction === 'start' ? 'Start bot' : 'Restart bot'}
              </Button>
            ) : null}
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
            {props.provider.canUnlink ? (
              <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>Unlink primary device</Button>
            ) : null}
          </Space>
        </>
      ) : null}
      {!linked && !providerActive && deviceLink ? (
        <>
          <Space wrap>
            <DeviceLinkButton primary onLink={deviceLink.onLink} loading={deviceLink.linking} disabled={deviceLink.busy} />
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
          </Space>
          {canStartPrimaryLink ? <LinkByHand>
            <Typography.Paragraph type="secondary">Shows a QR code and a pairing code here for the device that holds the account, when the primary device cannot link it.</Typography.Paragraph>
            <Button icon={<Play size={15} />} disabled={deviceLink.busy} onClick={() => void props.onStartLink()}>Start linking by hand</Button>
          </LinkByHand> : null}
        </>
      ) : null}
      {!linked && !providerActive && !deviceLink ? (
        <Space wrap>
          {canStartPrimaryLink ? (
            <Button type="primary" icon={<Play size={15} />} onClick={() => void props.onStartLink()}>{hasPriorPrimaryLink ? 'Link the primary device again' : 'Start linking'}</Button>
          ) : null}
          <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
        </Space>
      ) : null}
      {providerActive && deviceLink?.linking ? (
        <Alert type="info" showIcon message="The primary device is entering this connection's pairing code." description="Nothing to scan: the connection shows as linked when WhatsApp has logged it in." />
      ) : null}
      {providerActive && !deviceLink?.linking ? (
        <ActiveLinkingPanel
          title="Link the primary device"
          provider={props.provider}
          qrCode={qrCodeForProvider(props.session.session.qrCode, props.provider.providerId)}
          pairingCode={pairingCodeForProvider(props.session.session.pairingCode, props.provider.providerId)}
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

function AdditionalProvidersPanel(props: {
  deviceLink?: DeviceLink | undefined;
  session: WhatsAppSessionLinkState;
  providers: WhatsAppSessionProviderLinkState[];
  transportProviders: TransportProviderMetadata[];
  accountPhoneNumber: string | null;
  stale: boolean;
  canCancel: boolean;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onStartLink: (providerId: LinkableTransportProviderId) => Promise<void>;
  onUnlinkProvider: (providerId: LinkableTransportProviderId) => void;
  onRequestPairingCode: (
    providerId: LinkableTransportProviderId,
    phoneNumber: string
  ) => Promise<PairingCodeRequestResult | void>;
}): ReactElement {
  const activeProvider = props.providers.find((provider) => provider.active);
  const linkedCount = props.providers.filter(providerIsConfirmedLinked).length;
  return (
    <Section
      title="Extra connections"
      description="Additional WhatsApp clients the bot uses for features its main connection lacks."
      actions={<Space size="small">
        <StatusLabel tone={linkedCount === props.providers.length ? 'ok' : 'warning'}>{linkedCount} of {props.providers.length} linked</StatusLabel>
        <Button type="text" size="small" icon={<RefreshCw size={14} />} aria-label="Refresh extra connections" onClick={props.onRefresh} />
      </Space>}
    >
      <div className="m-list">
        {props.providers.map((provider) => {
          const linked = providerIsConfirmedLinked(provider);
          const providerLabel = transportProviderLabel(provider.providerId, props.transportProviders);
          const tone: Tone = linked ? 'ok' : provider.status === 'on_demand' ? 'info' : provider.status === 'mismatched' || provider.status === 'error' ? 'critical' : 'warning';
          const deviceLink = DEVICE_LINKED_PROVIDERS.includes(provider.providerId) ? props.deviceLink : undefined;
          return <EntityRow
            key={provider.providerId}
            leading={<Avatar shape="square" icon={<Link2 size={16} />} />}
            title={providerLabel}
            subtitle={provider.message ?? (linked ? 'Linked' : 'Not linked')}
            meta={<StatusLabel tone={tone}>{sentenceLabel(providerStatusLabel(provider.status))}</StatusLabel>}
            trailing={<>
              {!provider.active && !linked && deviceLink ? <>
                <DeviceLinkButton primary size="small" label="Link" onLink={deviceLink.onLink} disabled={props.session.session.active || deviceLink.busy}
                  ariaLabel={`Link ${providerLabel} with the primary device`} />
                <Button size="small" type="text" disabled={props.session.session.active || !provider.canLink || deviceLink.busy}
                  onClick={() => void props.onStartLink(provider.providerId)} aria-label={`Link ${providerLabel} by hand`}>By hand</Button>
              </> : null}
              {!provider.active && !linked && !deviceLink ? <Button size="small" type="primary" icon={<Play size={14} />} disabled={props.session.session.active || !provider.canLink} onClick={() => void props.onStartLink(provider.providerId)}>Link</Button> : null}
              {!provider.active && linked && provider.canUnlink ? <Button size="small" danger icon={<ShieldAlert size={14} />} disabled={props.session.session.active} onClick={() => props.onUnlinkProvider(provider.providerId)}>Unlink</Button> : null}
            </>}
          />;
        })}
      </div>
      {activeProvider && !providerIsConfirmedLinked(activeProvider) && props.deviceLink?.linking ? (
        <Alert type="info" showIcon message={`The primary device is entering the pairing code of ${transportProviderLabel(activeProvider.providerId, props.transportProviders)}.`} />
      ) : null}
      {activeProvider && !providerIsConfirmedLinked(activeProvider) && !props.deviceLink?.linking ? (
        <ActiveLinkingPanel
          title={`Link ${transportProviderLabel(activeProvider.providerId, props.transportProviders)}`}
          provider={activeProvider}
          qrCode={qrCodeForProvider(props.session.session.qrCode, activeProvider.providerId)}
          pairingCode={pairingCodeForProvider(props.session.session.pairingCode, activeProvider.providerId)}
          pairingCodePending={props.session.session.pairingCodePending}
          stale={props.stale}
          canCancel={props.canCancel}
          qrEmptyDescription="Waiting for WhatsApp to send a QR code"
          successMessage="Pairing code received."
          error={props.session.session.lastError}
          phoneNumber={props.accountPhoneNumber}
          onCancelLinking={props.onCancelLinking}
          onRefresh={props.onRefresh}
          onRequestPairingCode={(phoneNumber) => props.onRequestPairingCode(activeProvider.providerId, phoneNumber)}
        />
      ) : null}
    </Section>
  );
}

/** The QR-code and pairing-code path, folded away while the primary device can link the account. */
function LinkByHand(props: { children: ReactNode }): ReactElement {
  return <Collapse ghost size="small" className="link-by-hand"
    items={[{ key: 'manual', label: 'Link by hand (QR code or pairing code)', children: props.children }]} />;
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
            : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.qrEmptyDescription} />}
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
        {props.error ? <Alert type="error" showIcon message="The pairing code could not be requested" description={props.error} /> : null}
        <Space wrap>
          {props.canCancel ? (
            <Button icon={<Square size={15} />} onClick={() => void props.onCancelLinking()}>Cancel linking</Button>
          ) : null}
          <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
        </Space>
      </div>
    </div>
  );
}


function defaultTransportProviders(): TransportProviderMetadata[] {
  return [
    {
      id: 'whatsmeow',
      label: 'whatsmeow',
      kind: 'socket',
      primaryEligible: true,
      linkable: true,
      defaultOrder: 10
    },
    {
      id: 'baileys',
      label: 'Baileys',
      kind: 'socket',
      primaryEligible: true,
      linkable: true,
      defaultOrder: 20
    },
    {
      id: 'web',
      label: 'whatsapp-web.js',
      kind: 'web',
      primaryEligible: false,
      linkable: true,
      defaultOrder: 100
    }
  ];
}

function transportProviderLabel(providerId: string, providers: TransportProviderMetadata[] = defaultTransportProviders()): string {
  return providers.find((provider) => provider.id === providerId)?.label ?? providerId;
}

function normalizeProviderId(value: unknown, fallback = DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID): string {
  const providerId = String(value ?? '').trim();
  return providerId || fallback;
}

function primaryProviderOptions(providers: TransportProviderMetadata[], current?: string | undefined): Array<{ value: string; label: string }> {
  const currentProviderId = current ? normalizeProviderId(current, '') : '';
  const options = providers
    .filter((provider) => provider.primaryEligible)
    .sort((left, right) => (left.id === currentProviderId ? 0 : 1) - (right.id === currentProviderId ? 0 : 1) ||
      left.defaultOrder - right.defaultOrder ||
      left.label.localeCompare(right.label))
    .map((provider) => ({ value: provider.id, label: provider.label }));
  if (currentProviderId && !options.some((option) => option.value === currentProviderId)) {
    options.unshift({ value: currentProviderId, label: currentProviderId });
  }
  return options;
}

function primaryProviderIdForAccount(account: WhatsAppAccountGroup): SocketTransportProviderId {
  const configuredPrimary = selectAccountRuntime(account.runtimes)?.settings.waPrimaryTransportProvider;
  const linkedPrimary = account.providerLinks.find((link) => link.role === 'primary' && link.status === 'LINKED')?.providerId;
  const knownPrimary = account.providerLinks.find((link) => link.role === 'primary')?.providerId;
  return normalizeProviderId(configuredPrimary ?? linkedPrimary ?? knownPrimary);
}

function pairingCodeForProvider(
  pairingCode: WhatsAppPairingCodeView | null | undefined,
  providerId: string
): WhatsAppPairingCodeView | null | undefined {
  if (!pairingCode) {
    return pairingCode;
  }
  return (pairingCode.providerId ?? 'whatsmeow') === providerId ? pairingCode : null;
}

function qrCodeForProvider(
  qrCode: WhatsAppQrCodeView | null | undefined,
  providerId: string
): WhatsAppQrCodeView | null | undefined {
  if (!qrCode) {
    return qrCode;
  }
  return (qrCode.providerId ?? 'whatsmeow') === providerId ? qrCode : null;
}

function providerLinkRows(
  session: WhatsAppSessionLinkState['session'],
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState[] {
  const sourceRows = session.providers?.length
    ? session.providers
    : linkableProviderIds(primaryProviderId, transportProviders).map((providerId) => providerFallback(session, providerId, primaryProviderId, transportProviders));
  const sourceByProvider = new Map(sourceRows.map((provider) => [provider.providerId, provider]));
  const providerOrder = linkableProviderIds(primaryProviderId, transportProviders, sourceRows.map((provider) => provider.providerId));
  return providerOrder.map((providerId) => (
    decorateProviderRole(
      sourceByProvider.get(providerId) ?? providerFallback(session, providerId, primaryProviderId, transportProviders),
      primaryProviderId,
      transportProviders
    )
  ));
}

function providerIsConfirmedLinked(provider: WhatsAppSessionProviderLinkState): boolean {
  return provider.status === 'linked' && (provider.linked || Boolean(provider.userWid));
}

function linkableProviderIds(
  primaryProviderId: string,
  transportProviders: TransportProviderMetadata[],
  extraProviderIds: readonly string[] = []
): string[] {
  const extraProviderSet = new Set(extraProviderIds);
  const providers = orderedLinkableProviderMetadata(primaryProviderId, transportProviders, extraProviderIds);
  const catalogs = providerCapabilityViews(primaryProviderId, providers);
  return providers
    .filter((provider) => provider.id === primaryProviderId ||
      extraProviderSet.has(provider.id) ||
      (catalogs.get(provider.id)?.effectiveFeatures?.length ?? 0) > 0)
    .map((provider) => provider.id);
}

function orderedLinkableProviderMetadata(
  primaryProviderId: string,
  transportProviders: TransportProviderMetadata[],
  extraProviderIds: readonly string[] = []
): TransportProviderMetadata[] {
  const providerMap = new Map<string, TransportProviderMetadata>();
  for (const provider of [
    providerMetadataOrDefault(primaryProviderId, transportProviders),
    ...transportProviders,
    ...extraProviderIds.map((providerId) => providerMetadataOrDefault(providerId, transportProviders))
  ]) {
    if (provider.linkable && !providerMap.has(provider.id)) {
      providerMap.set(provider.id, provider);
    }
  }
  return [...providerMap.values()]
    .sort((left, right) => compareProviderMetadataForRuntimeOrder(primaryProviderId, left, right));
}

function providerMetadataOrDefault(providerId: string, providers: TransportProviderMetadata[]): TransportProviderMetadata {
  const testOnly = providerId === 'mock';
  return providers.find((provider) => provider.id === providerId) ?? {
    id: providerId,
    label: providerId,
    kind: providerId === 'web' || testOnly ? 'feature' : 'socket',
    primaryEligible: !testOnly && providerId !== 'web',
    linkable: !testOnly,
    defaultOrder: 500
  };
}

function providerCapabilityView(
  providerId: string,
  primaryProviderId: string,
  role: WhatsAppSessionProviderLinkState['role'],
  transportProviders: TransportProviderMetadata[]
): Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'> {
  const providers = orderedLinkableProviderMetadata(primaryProviderId, transportProviders, [providerId]);
  const catalog = providerCapabilityViews(primaryProviderId, providers).get(providerId);
  if (catalog) {
    return catalog;
  }
  const metadata = providerMetadataOrDefault(providerId, transportProviders);
  const capabilities = uniqueStrings(metadata.capabilities ?? []);
  const features = uniqueTransportFeatures(metadata.capabilities ?? []);
  return {
    capabilities,
    features,
    effectiveFeatures: role === 'primary' ? features : []
  };
}

function providerCapabilityViews(
  primaryProviderId: string,
  providers: readonly TransportProviderMetadata[]
): Map<string, Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>> {
  const catalogs = new Map<string, Pick<WhatsAppSessionProviderLinkState, 'capabilities' | 'features' | 'effectiveFeatures' | 'coveredByHigherPriorityFeatures'>>();
  const coveredFeatures = new Set<string>();
  for (const provider of providers) {
    const capabilities = uniqueStrings(provider.capabilities ?? []);
    const features = uniqueTransportFeatures(provider.capabilities ?? []);
    if (provider.id === primaryProviderId) {
      catalogs.set(provider.id, {
        capabilities,
        features,
        effectiveFeatures: features
      });
    } else {
      const effectiveFeatures = features.filter((feature) => !coveredFeatures.has(feature));
      const effectiveSet = new Set(effectiveFeatures);
      const coveredByHigherPriorityFeatures = features.filter((feature) => !effectiveSet.has(feature));
      catalogs.set(provider.id, {
        capabilities,
        features,
        effectiveFeatures,
        coveredByHigherPriorityFeatures
      });
    }
    for (const feature of features) {
      coveredFeatures.add(feature);
    }
  }
  return catalogs;
}

function uniqueTransportFeatures(capabilities: readonly string[]): string[] {
  return uniqueStrings(capabilities).filter((methodName) => !TRANSPORT_LIFECYCLE_METHOD_NAMES.has(methodName));
}

function uniqueStrings(values: readonly string[]): string[] {
  return values.filter((value, index, all) => value && all.indexOf(value) === index);
}

function compareProviderMetadataForRuntimeOrder(
  primaryProviderId: string,
  left: TransportProviderMetadata,
  right: TransportProviderMetadata
): number {
  return providerRuntimeTier(primaryProviderId, left) - providerRuntimeTier(primaryProviderId, right) ||
    left.defaultOrder - right.defaultOrder ||
    left.label.localeCompare(right.label) ||
    left.id.localeCompare(right.id);
}

function providerRuntimeTier(primaryProviderId: string, provider: TransportProviderMetadata): number {
  if (provider.id === primaryProviderId) return 0;
  if (provider.kind === 'socket' || provider.primaryEligible) return 1;
  if (provider.kind === 'web') return 2;
  if (provider.kind === 'feature') return 3;
  return 4;
}

function providerFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: LinkableTransportProviderId,
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  if (providerId === primaryProviderId) {
    return primaryProviderFallback(session, primaryProviderId, transportProviders);
  }
  return featureProviderFallback(session, providerId, transportProviders);
}

function primaryProviderFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const linked = Boolean(session.wid);
  const providerLabel = transportProviderLabel(providerId, transportProviders);
  return {
    providerId,
    role: 'primary',
    status: linked ? 'linked' : 'unlinked',
    linked,
    active: session.active,
    canLink: !linked,
    canRequestPairingCode: true,
    canUnlink: linked,
    ...(session.wid ? { userWid: session.wid } : {}),
    message: linked ? `Primary ${providerLabel} transport is linked.` : `No primary ${providerLabel} transport is linked.`
  };
}

function featureProviderFallback(
  session: WhatsAppSessionLinkState['session'],
  providerId: LinkableTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const linked = providerId === 'whatsmeow' ? Boolean(session.wid) : false;
  return {
    providerId,
    role: 'feature',
    status: linked ? 'saved_credentials' : 'unlinked',
    linked,
    active: false,
    canLink: !linked,
    canRequestPairingCode: true,
    canUnlink: linked,
    ...(linked && session.wid ? { userWid: session.wid } : {}),
    message: providerCredentialsMessage(providerId, linked, 'feature', transportProviders)
  };
}

function decorateProviderRole(
  provider: WhatsAppSessionProviderLinkState,
  primaryProviderId: SocketTransportProviderId,
  transportProviders: TransportProviderMetadata[]
): WhatsAppSessionProviderLinkState {
  const role = provider.providerId === primaryProviderId ? 'primary' : 'feature';
  const catalog = providerCapabilityView(provider.providerId, primaryProviderId, role, transportProviders);
  return {
    ...provider,
    role,
    ...catalog,
    message: provider.message ?? providerCredentialsMessage(provider.providerId, provider.linked, role, transportProviders)
  };
}

function providerCredentialsMessage(
  providerId: LinkableTransportProviderId,
  linked: boolean,
  role: WhatsAppSessionProviderLinkState['role'],
  transportProviders: TransportProviderMetadata[] = defaultTransportProviders()
): string {
  const providerLabel = transportProviderLabel(providerId, transportProviders);
  if (role === 'primary') {
    return linked
      ? `Primary ${providerLabel} transport is linked.`
      : `No primary ${providerLabel} transport is linked.`;
  }
  return linked
    ? `Saved ${providerLabel} secondary provider credentials are present.`
    : `No saved ${providerLabel} secondary provider credentials were found.`;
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
  const { message } = App.useApp();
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
        message.info('Pairing code request accepted. The code will appear here automatically.');
        return;
      }
      if (result?.linked) {
        message.success('Provider linked; no pairing code was needed.');
        return;
      }
      setRequestedCode(result?.code ?? '');
      message.success(props.successMessage);
    } catch (error) {
      message.error(errorMessage(error));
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
          icon={<RefreshCw size={15} />}
          onClick={() => void requestPairingCode()}
          loading={requesting || Boolean(props.pending)}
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
  if (status === 'saved_credentials') {
    return 'saved auth only';
  }
  if (status === 'on_demand') {
    return 'on demand';
  }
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
