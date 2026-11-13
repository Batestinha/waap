import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { App, Alert, Avatar, Button, Drawer, Empty, Input, Select, Space, Typography } from 'antd';
import { Globe, Link2, Play, Plus, RefreshCw, RotateCw, Server, ShieldAlert, Smartphone, Square, Trash2 } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import {
  DangerRow, DangerZone, DetailBody, DetailHeader, EmptyState, EntityRow, FactList, FilterBar, RailHeader, RailList, Section, SettingRow,
  SplitWorkspace, StatusLabel, formatWhen, useIsPhone, type Tone
} from '../../components/modern';
import { AccountRuntimePanel } from '../runtime/ContainerRuntimePage';
import { WhatsAppWebPanel } from '../whatsappWeb/WhatsAppWebPage';
import type {
  WhatsAppSessionSummary,
  AccountRuntimeState,
  LauncherState,
  LinkableTransportProviderId,
  TransportProviderMetadata,
  WhatsAppAccountSummary,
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

interface WhatsAppAccountGroup {
  id: string;
  displayLabel: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppAccountPhoneNumber: string | null;
  whatsAppAccountFormattedPhoneNumber: string | null;
  providerLinks: WhatsAppProviderLinkSummary[];
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  wid: string | null;
  state: string | null;
  lastReadyAt: string | null;
  sessionCount: number;
  runtimeCount: number;
  runningRuntimes: number;
  enabledRuntimes: number;
  sessions: WhatsAppSessionSummary[];
  runtimes: AccountRuntimeState[];
}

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

type AccountTab = 'connection' | 'runtime' | 'web';
const ACCOUNT_TABS: Array<{ id: AccountTab; label: string; icon: ReactElement }> = [
  { id: 'connection', label: 'Connection', icon: <Link2 size={16} /> },
  { id: 'runtime', label: 'Bot', icon: <Server size={16} /> },
  { id: 'web', label: 'WhatsApp Web', icon: <Globe size={16} /> }
];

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
  const state = usePageData<LauncherState>('/api/v1/accounts', props.refreshKey, props.onAuthLost);
  const phone = useIsPhone();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [linkOpen, setLinkOpen] = useState(false);
  const runtimePage = props.manifest.modules.flatMap((module) => module.pages).find((page) => page.id === 'container-runtime');

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const accounts = whatsAppAccountGroups(data.accounts ?? [], data.runtimes, data.sessions ?? []);
        const requestedRuntime = params.get('runtimeBindingId');
        const requested = params.get('account');
        const selectedAccount = accounts.find((account) => account.id === requested)
          ?? (requested ? null : accounts.find((account) => requestedRuntime && account.runtimes.some((runtime) => runtime.runtimeBindingId === requestedRuntime)))
          ?? (!phone ? accounts[0] ?? null : null);
        const tab = (ACCOUNT_TABS.some((item) => item.id === params.get('tab')) ? params.get('tab') : 'connection') as AccountTab;
        const select = (account: WhatsAppAccountGroup | null, nextTab?: AccountTab) => {
          const next = new URLSearchParams(params);
          if (account) next.set('account', account.id); else next.delete('account');
          if (nextTab) next.set('tab', nextTab); else if (!account) next.delete('tab');
          setParams(next);
        };
        const normalized = query.trim().toLowerCase();
        const visible = normalized ? accounts.filter((account) => accountSearchText(account).toLowerCase().includes(normalized)) : accounts;
        const transportProviders = data.transportProviders ?? defaultTransportProviders();
        return (
          <>
            <SplitWorkspace
              className={`accounts-split ${selectedAccount && tab === 'web' ? 'whatsapp-web-workspace' : ''}`}
              railWidth={330}
              hasDetail={Boolean(phone && selectedAccount && (requested || params.get('tab')))}
              rail={<>
                <RailHeader title="WhatsApp accounts" actions={<Button type="primary" size="small" icon={<Plus size={15} />} onClick={() => setLinkOpen(true)}>Link a phone</Button>}>
                  {accounts.length >= 6 ? <FilterBar query={query} onQuery={setQuery} placeholder="Find an account" /> : null}
                </RailHeader>
                <RailList label="WhatsApp accounts">
                  {visible.length ? visible.map((account) => {
                    const status = accountTone(account);
                    return <EntityRow key={account.id} selected={account.id === selectedAccount?.id} onClick={() => select(account, tab)}
                      leading={<Avatar icon={<Smartphone size={17} />} />}
                      title={account.displayLabel}
                      subtitle={account.whatsAppAccountFormattedPhoneNumber ?? account.whatsAppAccountPhoneNumber ?? 'No phone number yet'}
                      meta={<StatusLabel tone={status.tone}>{status.label}</StatusLabel>} />;
                  }) : <EmptyState compact icon={<Smartphone size={22} />} title={accounts.length ? 'No account matches' : 'No WhatsApp accounts yet'}
                    description={accounts.length ? undefined : 'Link a phone to give the bot a WhatsApp account.'}
                    action={accounts.length ? undefined : <Button type="primary" icon={<Plus size={15} />} onClick={() => setLinkOpen(true)}>Link a phone</Button>} />}
                </RailList>
              </>}
              detail={selectedAccount ? <AccountDetail
                account={selectedAccount}
                tab={tab}
                onTab={(next) => select(selectedAccount, next)}
                onBack={phone ? () => select(null) : undefined}
                transportProviders={transportProviders}
                runtimeApiPath={runtimePage?.apiPath ?? '/api/v1/container-runtime'}
                routed={props}
                onChanged={state.reload}
                onDeleted={() => { select(null); state.reload(); }}
              /> : <EmptyState icon={<Smartphone size={22} />} title="Pick an account" description="Select a WhatsApp account to see its connection, its bot and WhatsApp Web." />}
            />
            <Drawer title="Link a phone" open={linkOpen} onClose={() => setLinkOpen(false)} width={phone ? '100%' : 480} destroyOnClose>
              <LinkPrimaryProviderForm
                transportProviders={transportProviders}
                onStarted={() => {
                  setLinkOpen(false);
                  state.reload();
                }}
              />
            </Drawer>
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountDetail(props: {
  account: WhatsAppAccountGroup;
  tab: AccountTab;
  onTab: (tab: AccountTab) => void;
  onBack?: (() => void) | undefined;
  transportProviders: TransportProviderMetadata[];
  runtimeApiPath: string;
  routed: RoutedPageProps;
  onChanged: () => void;
  onDeleted: () => void;
}): ReactElement {
  const status = accountTone(props.account);
  const runtime = selectAccountRuntime(props.account.runtimes);
  return <>
    <DetailHeader
      onBack={props.onBack}
      backLabel="Back to accounts"
      leading={<Avatar size={40} icon={<Smartphone size={18} />} />}
      title={props.account.displayLabel}
      subtitle={<><StatusLabel tone={status.tone}>{status.label}</StatusLabel><span>{props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber ?? ''}</span></>}
      tabs={ACCOUNT_TABS}
      activeTab={props.tab}
      onTab={(id) => props.onTab(id as AccountTab)}
    />
    <DetailBody>
      {props.tab === 'connection' ? <>
        <SessionWorkspace
          account={props.account}
          transportProviders={props.transportProviders}
          onChanged={props.onChanged}
          refreshKey={props.routed.refreshKey}
          onAuthLost={props.routed.onAuthLost}
        />
        {props.account.whatsAppAccountId ? <DangerZone>
          <DangerRow title="Delete this account" description="Removes the account, its phone links and its bot from WABP. The phone keeps WhatsApp." action={<DeleteAccountButton account={props.account} onDeleted={props.onDeleted} />} />
        </DangerZone> : null}
      </> : null}
      {props.tab === 'runtime' ? <AccountRuntimePanel apiPath={props.runtimeApiPath} whatsAppAccountId={props.account.whatsAppAccountId}
        runtimeBindingId={runtime?.runtimeBindingId} refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} runtimeContext={props.routed.runtimeContext} /> : null}
      {props.tab === 'web' ? <WhatsAppWebPanel whatsAppSessionId={props.account.whatsAppSessionId} label={props.account.displayLabel}
        refreshKey={props.routed.refreshKey} onAuthLost={props.routed.onAuthLost} /> : null}
    </DetailBody>
  </>;
}

function LinkPrimaryProviderForm(props: {
  transportProviders: TransportProviderMetadata[];
  onStarted: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const [primaryProviderId, setPrimaryProviderId] = useState(DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID);
  const [phoneNumber, setPhoneNumber] = useState('');
  const [starting, setStarting] = useState(false);
  return (
    <div className="link-account-form">
      <Typography.Paragraph type="secondary">Give the bot its own WhatsApp account by linking a phone, the same way you link WhatsApp Web. After you start, a QR code and a pairing code appear on the account's Connection tab.</Typography.Paragraph>
      <SettingRow label="Phone number" help="With country code. Needed for a pairing code; leave empty to scan a QR code instead." stacked>
        <Input value={phoneNumber} onChange={(event) => setPhoneNumber(event.target.value)} placeholder="+351 912 345 678" inputMode="tel" aria-label="Phone number" />
      </SettingRow>
      <SettingRow label="Connection method" help="How the bot talks to WhatsApp. Keep the default unless told otherwise." stacked>
        <Select
          className="full-width"
          showSearch
          optionFilterProp="label"
          value={primaryProviderId}
          options={primaryProviderOptions(props.transportProviders, primaryProviderId)}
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
            message.success('Linking started. Open the new account to finish on your phone.');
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
        ? `The running bot for ${label} is stopped first. Its phone links and settings are removed from WABP.`
        : `This removes ${label}, its phone links and its bot from WABP.`,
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
  return (
    <SessionLinkingPanel
      account={props.account}
      transportProviders={props.transportProviders}
      linkState={linkState}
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
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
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
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <AccountRuntimeAlert account={props.account} session={data.session} />
            <PrimaryWhatsAppLinkPanel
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

function AccountRuntimeAlert(props: {
  account: WhatsAppAccountGroup;
  session: WhatsAppSessionLinkState['session'];
}): ReactElement | null {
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

function PrimaryWhatsAppLinkPanel(props: {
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
  const statusTone: Tone = linked ? 'ok' : providerActive ? 'info' : props.provider.status === 'mismatched' || props.provider.status === 'error' ? 'critical' : 'warning';
  return (
    <Section
      title="Phone link"
      description="The phone whose WhatsApp account the bot uses."
      actions={<StatusLabel tone={statusTone}>{providerActive ? 'Linking now' : linked ? 'Linked' : sentenceLabel(providerStatusLabel(props.provider.status))}</StatusLabel>}
    >
      <FactList facts={[
        { label: 'Account', value: props.account.displayLabel },
        { label: 'Phone', value: props.account.whatsAppAccountFormattedPhoneNumber ?? props.account.whatsAppAccountPhoneNumber ?? (linked && providerWid ? `+${providerWid.split('@')[0]?.split(':')[0]}` : 'Not linked') },
        { label: 'Last connected', value: props.session.session.readyAt ? formatWhen(props.session.session.readyAt) : 'Never' },
        { label: 'Last QR code', value: providerActive && props.session.session.lastQrAt ? formatWhen(props.session.session.lastQrAt) : null },
        { label: 'WhatsApp ID', value: null, copy: linked && providerWid ? providerWid : undefined, technical: true },
        { label: 'Connection method', value: providerLabel, technical: true },
        { label: 'Session', value: null, copy: props.session.session.whatsAppSessionId, technical: true }
      ]} />
      <SettingRow label="Connection method" help="How the bot talks to WhatsApp. Changing it needs the phone to be linked again.">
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
              message="The phone is linked."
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
              <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>Unlink phone</Button>
            ) : null}
          </Space>
        </>
      ) : null}
      {!linked && !providerActive ? (
        <Space wrap>
          {canStartPrimaryLink ? (
            <Button type="primary" icon={<Play size={15} />} onClick={() => void props.onStartLink()}>{hasPriorPrimaryLink ? 'Link the phone again' : 'Start linking'}</Button>
          ) : null}
          <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
        </Space>
      ) : null}
      {providerActive ? (
        <ActiveLinkingPanel
          title="Link the phone"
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
          return <EntityRow
            key={provider.providerId}
            leading={<Avatar shape="square" icon={<Link2 size={16} />} />}
            title={providerLabel}
            subtitle={provider.message ?? (linked ? 'Linked' : 'Not linked')}
            meta={<StatusLabel tone={tone}>{sentenceLabel(providerStatusLabel(provider.status))}</StatusLabel>}
            trailing={<>
              {!provider.active && !linked ? <Button size="small" type="primary" icon={<Play size={14} />} disabled={props.session.session.active || !provider.canLink} onClick={() => void props.onStartLink(provider.providerId)}>Link</Button> : null}
              {!provider.active && linked && provider.canUnlink ? <Button size="small" danger icon={<ShieldAlert size={14} />} disabled={props.session.session.active} onClick={() => props.onUnlinkProvider(provider.providerId)}>Unlink</Button> : null}
            </>}
          />;
        })}
      </div>
      {activeProvider && !providerIsConfirmedLinked(activeProvider) ? (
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
          <li>On the phone, open WhatsApp → Settings → Linked devices.</li>
          <li>Tap <strong>Link a device</strong> and scan this QR code.</li>
          <li>Or tap <strong>Link with phone number instead</strong> and type the pairing code below.</li>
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
          placeholder="Phone number with country code"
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

function whatsAppAccountGroups(
  accounts: WhatsAppAccountSummary[],
  runtimes: AccountRuntimeState[],
  sessions: WhatsAppSessionSummary[]
): WhatsAppAccountGroup[] {
  const sessionsByAccountId = new Map<string, WhatsAppSessionSummary[]>();
  for (const session of sessions) {
    if (!session.whatsAppAccountId) {
      continue;
    }
    sessionsByAccountId.set(session.whatsAppAccountId, [
      ...(sessionsByAccountId.get(session.whatsAppAccountId) ?? []),
      session
    ]);
  }
  return accounts
    .filter(visibleWhatsAppAccount)
    .map((account) => {
      const accountRuntimes = runtimes.filter((runtime) => runtime.whatsAppAccountId === account.whatsAppAccountId);
      const accountSessions = uniqueSessionSummaries([
        ...(sessionsByAccountId.get(account.whatsAppAccountId) ?? []),
        ...sessions.filter((session) => account.sessionIds.includes(session.whatsAppSessionId))
      ]);
      const activeSession = selectActiveLinkSession(accountSessions);
      const runtime = selectAccountRuntime(accountRuntimes);
      const selectedSession = activeSession ?? (runtime
        ? sessionSummaryForRuntime(runtime)
        : selectAccountSession(accountSessions));
      return {
        id: account.whatsAppAccountId,
        displayLabel: accountDisplayLabel(account.displayName, account.formattedPhoneNumber, account.wid, account.whatsAppAccountId),
        whatsAppAccountId: account.whatsAppAccountId,
        whatsAppAccountDisplayName: account.displayName,
        whatsAppAccountWid: account.wid,
        whatsAppAccountPhoneNumber: account.phoneNumber,
        whatsAppAccountFormattedPhoneNumber: account.formattedPhoneNumber,
        providerLinks: account.providerLinks,
        whatsAppSessionId: selectedSession?.whatsAppSessionId ?? account.sessionIds[0] ?? account.whatsAppAccountId,
        whatsAppSessionDisplayName: selectedSession?.whatsAppSessionDisplayName ?? account.displayName,
        wid: selectedSession?.whatsAppSessionWid ?? account.wid,
        state: selectedSession?.whatsAppSessionState ?? null,
        lastReadyAt: latestTimestamp(
          latestTimestamp(account.lastReadyAt, latestSessionReadyAt(accountSessions)),
          latestRuntimeReadyAt(accountRuntimes)
        ),
        sessionCount: uniqueStrings([...account.sessionIds, ...accountSessions.map((session) => session.whatsAppSessionId)]).length,
        runtimeCount: accountRuntimes.length,
        runningRuntimes: accountRuntimes.filter((candidate) => candidate.bot.running).length,
        enabledRuntimes: accountRuntimes.length,
        sessions: accountSessions,
        runtimes: accountRuntimes
      };
    })
    .sort((left, right) => left.displayLabel.localeCompare(right.displayLabel) || left.id.localeCompare(right.id));
}

function visibleWhatsAppAccount(account: WhatsAppAccountSummary): boolean {
  return Boolean(account.phoneNumber?.trim() || account.formattedPhoneNumber?.trim() || account.wid?.trim());
}

function selectAccountRuntime(runtimes: AccountRuntimeState[]): AccountRuntimeState | null {
  return [...runtimes].sort((left, right) =>
    Number(right.bot.running) - Number(left.bot.running) ||
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

function selectActiveLinkSession(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary | null {
  return [...sessions].filter((session) => sessionIsActiveLinkState(session.whatsAppSessionState)).sort((left, right) =>
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

function selectAccountSession(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary | null {
  return [...sessions].sort((left, right) =>
    sessionStatePriority(right.whatsAppSessionState) - sessionStatePriority(left.whatsAppSessionState) ||
    compareNullableTimestamp(right.whatsAppSessionLastReadyAt, left.whatsAppSessionLastReadyAt) ||
    left.whatsAppSessionId.localeCompare(right.whatsAppSessionId)
  )[0] ?? null;
}

function sessionStatePriority(state: string | null): number {
  if (state === 'READY') return 4;
  if (state === 'PAIRING_CODE_WAITING' || state === 'QR_WAITING' || state === 'STARTING') return 3;
  if (state === 'DISCONNECTED') return 2;
  if (state === 'UNLINKED') return 1;
  return 0;
}

function sessionIsActiveLinkState(state: string | null): boolean {
  return state === 'STARTING' ||
    state === 'QR_WAITING' ||
    state === 'PAIRING_CODE_WAITING' ||
    state === 'UNLINKING';
}

function sessionSummaryForRuntime(runtime: AccountRuntimeState): WhatsAppSessionSummary {
  return {
    whatsAppSessionId: runtime.whatsAppSessionId,
    whatsAppAccountId: runtime.whatsAppAccountId,
    whatsAppAccountDisplayName: runtime.whatsAppAccountDisplayName,
    whatsAppAccountWid: runtime.whatsAppAccountWid,
    whatsAppAccountPhoneNumber: runtime.whatsAppAccountPhoneNumber,
    whatsAppAccountFormattedPhoneNumber: runtime.whatsAppAccountFormattedPhoneNumber,
    whatsAppSessionRole: runtime.whatsAppSessionRole,
    whatsAppSessionDisplayName: runtime.whatsAppSessionDisplayName,
    whatsAppSessionWid: runtime.whatsAppSessionWid,
    whatsAppSessionState: runtime.whatsAppSessionState,
    whatsAppSessionLastReadyAt: runtime.whatsAppSessionLastReadyAt
  };
}

function uniqueSessionSummaries(sessions: WhatsAppSessionSummary[]): WhatsAppSessionSummary[] {
  const byId = new Map<string, WhatsAppSessionSummary>();
  for (const session of sessions) {
    byId.set(session.whatsAppSessionId, session);
  }
  return [...byId.values()];
}

function latestSessionReadyAt(sessions: WhatsAppSessionSummary[]): string | null {
  return sessions.reduce((latest, session) => latestTimestamp(latest, session.whatsAppSessionLastReadyAt), null as string | null);
}

function latestRuntimeReadyAt(runtimes: AccountRuntimeState[]): string | null {
  return runtimes.reduce((latest, runtime) => latestTimestamp(latest, runtime.whatsAppSessionLastReadyAt), null as string | null);
}

function compareNullableTimestamp(left: string | null, right: string | null): number {
  if (!left && !right) return 0;
  if (!left) return -1;
  if (!right) return 1;
  return left.localeCompare(right);
}

function accountSubtitle(account: WhatsAppAccountGroup): string {
  return [
    accountReadiness(account).shortLabel,
    account.whatsAppAccountFormattedPhoneNumber ?? account.whatsAppAccountPhoneNumber,
    account.whatsAppAccountWid
  ].filter(Boolean).join(' / ');
}

function runtimeSummary(account: WhatsAppAccountGroup): string {
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'runtime_missing') {
    return 'Not configured';
  }
  if (operationalState === 'runtime_stopped') {
    return account.runtimeCount === 1
      ? '1 configured runtime, bot stopped'
      : `${account.runtimeCount} configured runtimes, bots stopped`;
  }
  if (operationalState === 'ready') {
    return account.runningRuntimes === 1 ? '1 ready runtime' : `${account.runningRuntimes} ready runtimes`;
  }
  return account.runningRuntimes === 1
    ? '1 running runtime, WhatsApp not ready'
    : `${account.runningRuntimes} running runtimes, WhatsApp not ready`;
}

function accountSearchText(account: WhatsAppAccountGroup): string {
  return [
    account.displayLabel,
    account.whatsAppAccountFormattedPhoneNumber,
    account.whatsAppAccountPhoneNumber,
    account.whatsAppAccountWid,
    account.whatsAppAccountId,
    account.whatsAppSessionId
  ].filter(Boolean).join(' ');
}

function accountWhatsappReady(account: WhatsAppAccountGroup): boolean {
  return whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  }) === 'ready';
}

function accountHasPriorLinkedIdentity(account: WhatsAppAccountGroup): boolean {
  return Boolean(
    account.whatsAppAccountWid?.trim() ||
    account.wid?.trim()
  );
}

function accountReadiness(account: WhatsAppAccountGroup, lastError?: string | null | undefined): {
  ready: boolean;
  shortLabel: string;
  message: string;
  description: string;
} {
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'ready') {
    return {
      ready: true,
      shortLabel: 'WhatsApp ready',
      message: 'WhatsApp is ready.',
      description: 'The account bot runtime is healthy and the selected WhatsApp session is ready.'
    };
  }
  const sessionState = account.state ? account.state.toLowerCase().replaceAll('_', ' ') : 'unknown';
  if (operationalState === 'runtime_missing') {
    return {
      ready: false,
      shortLabel: 'Bot not configured',
      message: 'No bot is configured for this account.',
      description: `No bot runtime can bring selected session ${account.whatsAppSessionId} online.`
    };
  }
  if (operationalState === 'runtime_stopped') {
    return {
      ready: false,
      shortLabel: 'Bot stopped',
      message: 'The bot is stopped for this account.',
      description: `Selected session ${account.whatsAppSessionId} is ${sessionState}. Start the configured bot to bring WhatsApp online.`
    };
  }
  const errorText = lastError ? ` Last error: ${lastError}` : '';
  return {
    ready: false,
    shortLabel: account.state === 'DISCONNECTED' ? 'WhatsApp disconnected' : 'WhatsApp not ready',
    message: 'WhatsApp is not ready for this account.',
    description: `Selected session ${account.whatsAppSessionId} is ${sessionState}. ${runtimeSummary(account)}.${errorText}`
  };
}

function linkedPrimaryProviderDescription(account: WhatsAppAccountGroup, providerSetupActive: boolean): string {
  if (providerSetupActive) {
    return 'Provider setup is in progress. Finish or cancel it before starting the bot.';
  }
  const operationalState = whatsAppAccountOperationalState({
    sessionState: account.state,
    runtimeCount: account.runtimeCount,
    runningRuntimeCount: account.runningRuntimes
  });
  if (operationalState === 'runtime_missing') {
    return 'No bot runtime is configured for this linked account.';
  }
  if (operationalState === 'runtime_stopped') {
    return 'The bot runtime is stopped. Start the bot to bring WhatsApp online.';
  }
  return 'The bot is running, but WhatsApp is not ready. Restart the bot to retry the connection.';
}

function accountDisplayLabel(
  displayName: string | null | undefined,
  formattedPhoneNumber: string | null | undefined,
  wid: string | null | undefined,
  fallback: string
): string {
  return readableAccountDisplayName(displayName, [formattedPhoneNumber, wid, fallback])
    || formattedPhoneNumber?.trim()
    || wid?.trim()
    || fallback;
}

function readableAccountDisplayName(value: string | null | undefined, placeholders: Array<string | null | undefined>): string | null {
  const trimmed = value?.trim();
  if (!trimmed) {
    return null;
  }
  const normalizedValues = normalizeLabelPlaceholderCandidates(trimmed);
  if (/^wa-(?:link|session)-[a-z0-9-]+$/i.test(trimmed)) {
    return null;
  }
  for (const placeholder of placeholders) {
    const candidate = placeholder?.trim();
    if (candidate && normalizedValues.some((valueCandidate) => normalizeLabelPlaceholderCandidates(candidate).includes(valueCandidate))) {
      return null;
    }
  }
  return trimmed;
}

function normalizeLabelPlaceholderCandidates(value: string): string[] {
  const normalized = value.trim().toLowerCase().replace(/[^\da-z@.]/gi, '');
  const values = [normalized];
  const [localPart, server] = normalized.split('@', 2);
  if (server && localPart && /^\d{7,15}$/.test(localPart)) {
    values.push(localPart);
  }
  return [...new Set(values.filter(Boolean))];
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}

function isStaleLinkSession(session: WhatsAppSessionLinkState['session']): boolean {
  if (!session || session.active) return false;
  return ['STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'UNLINKING', 'DISCONNECTED'].includes(session.state);
}
