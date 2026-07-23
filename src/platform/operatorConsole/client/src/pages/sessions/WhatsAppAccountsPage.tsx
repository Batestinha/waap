import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Empty, Input, Select, Space, Table, Typography } from 'antd';
import { Play, RefreshCw, ShieldAlert, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import { asRecord, stringValue } from '../../components/value';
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

interface WhatsAppSessionGroup {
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

type SocketTransportProviderId = string;

const DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID = 'whatsmeow';
const TRANSPORT_LIFECYCLE_METHOD_NAMES = new Set(['start', 'stop']);

export function WhatsAppAccountsProvidersPage(props: RoutedPageProps): ReactElement {
  return (
    <div className="whatsapp-accounts-providers-page">
      <WhatsAppAccountsWorkspace {...props} />
    </div>
  );
}

function WhatsAppAccountsWorkspace(props: RoutedPageProps): ReactElement {
  const state = usePageData<LauncherState>('/api/v1/accounts', props.refreshKey, props.onAuthLost);
  const [selectedSessionId, setSelectedSessionId] = useState('');

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const sessions = whatsAppSessionGroups(data.accounts ?? [], data.runtimes, data.sessions ?? []);
        const selectedSession = sessions.find((session) => session.id === selectedSessionId) ?? sessions[0] ?? null;
        return (
          <>
            <WorkspaceStack>
              <WorkbenchLayout
                rail={(
                  <EntityRail
                    title="Primary Provider"
                  >
                    <LinkPrimaryProviderForm
                      transportProviders={data.transportProviders ?? defaultTransportProviders()}
                      onStarted={(sessionId) => {
                        setSelectedSessionId(sessionId);
                        state.reload();
                      }}
                    />
                    <ResourceList
                      rows={sessions}
                      preferredColumns={['displayLabel', 'whatsAppAccountFormattedPhoneNumber', 'whatsAppAccountWid', 'sessionCount', 'runtimeCount', 'runningRuntimes', 'lastReadyAt']}
                      hiddenColumns={['id', 'runtimes', 'sessions', 'whatsAppAccountId', 'whatsAppAccountPhoneNumber', 'providerLinks', 'whatsAppSessionId', 'whatsAppSessionDisplayName', 'wid', 'state', 'enabledRuntimes', 'whatsAppAccountDisplayName']}
                      onInspect={(row) => {
                        setSelectedSessionId(stringValue(asRecord(row).id));
                      }}
                      actions={(row) => (
                        <AccountRailActions
                          account={asRecord(row) as unknown as WhatsAppSessionGroup}
                          onChanged={state.reload}
                        />
                      )}
                    />
                  </EntityRail>
                )}
                workspace={(
                  <SessionWorkspace
                    account={selectedSession}
                    transportProviders={data.transportProviders ?? defaultTransportProviders()}
                    onChanged={state.reload}
                    refreshKey={props.refreshKey}
                    onAuthLost={props.onAuthLost}
                  />
                )}
              />
            </WorkspaceStack>
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function LinkPrimaryProviderForm(props: {
  transportProviders: TransportProviderMetadata[];
  onStarted: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const [primaryProviderId, setPrimaryProviderId] = useState(DEFAULT_PRIMARY_TRANSPORT_PROVIDER_ID);
  const [phoneNumber, setPhoneNumber] = useState('');
  return (
    <Space direction="vertical" size="small" className="full-width account-save-form">
      <Select
        className="full-width"
        showSearch
        optionFilterProp="label"
        value={primaryProviderId}
        options={primaryProviderOptions(props.transportProviders, primaryProviderId)}
        onChange={setPrimaryProviderId}
      />
      <div className="pairing-code-request-row">
        <Input
          value={phoneNumber}
          onChange={(event) => setPhoneNumber(event.target.value)}
          placeholder="Phone number with country code"
        />
        <Button
          type="primary"
          icon={<Play size={15} />}
          onClick={async () => {
            try {
              const linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
                method: 'POST',
                bodyJson: {
                  primaryProviderId,
                  ...(phoneNumber.trim() ? { phoneNumber: phoneNumber.trim() } : {})
                }
              });
              message.success('Primary provider linking started.');
              props.onStarted(linked.session.whatsAppSessionId);
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          Link Primary Provider
        </Button>
      </div>
    </Space>
  );
}

function AccountRailActions(props: { account: WhatsAppSessionGroup; onChanged: () => void }): ReactElement {
  const { message, modal } = App.useApp();
  const providerLinks = props.account.providerLinks ?? [];
  const linked = providerLinks.filter((link) => link.status === 'LINKED');
  const deleteAccount = () => {
    if (!props.account.whatsAppAccountId) {
      return;
    }
    const label = props.account.displayLabel;
    modal.confirm({
      title: 'Delete WhatsApp account',
      content: props.account.runningRuntimes > 0
        ? `Delete ${label}? The running bot for this account will be stopped first.`
        : `Delete ${label}? This removes the account, linked sessions, provider links, and bot binding.`,
      okText: 'Delete account',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(props.account.whatsAppAccountId ?? '')}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, stopRunningRuntime: props.account.runningRuntimes > 0 }
          });
          message.success('WhatsApp account deleted.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return (
    <Space size={4} wrap>
      {linked.length ? linked.map((link) => (
        <StatusTag key={link.providerId} value={link.providerLabel} positive={[link.providerLabel.toLowerCase()]} />
      )) : <StatusTag value="none" negative={['none']} />}
      {props.account.providerLinks.some((link) => link.status === 'MISMATCHED' || link.status === 'ERROR') ? (
        <StatusTag value="attention" negative={['attention']} />
      ) : null}
      {props.account.whatsAppAccountId ? (
        <Button
          size="small"
          danger
          icon={<Trash2 size={14} />}
          aria-label="Delete WhatsApp account"
          onClick={deleteAccount}
        />
      ) : null}
    </Space>
  );
}

function SessionWorkspace(props: {
  account: WhatsAppSessionGroup | null;
  transportProviders: TransportProviderMetadata[];
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement | null {
  const account = props.account;
  const linkState = useOptionalPageData<WhatsAppSessionLinkState>(
    account ? `/api/v1/whatsapp-sessions/${encodeURIComponent(account.whatsAppSessionId)}/link` : null,
    props.refreshKey,
    props.onAuthLost
  );

  if (!account) {
    return (
      <EntityWorkspace
        title="WhatsApp Account"
        emptyDescription="Select or link a WhatsApp account to manage its bot."
      />
    );
  }

  return (
    <EntityWorkspace
      title={account.displayLabel}
      description={account.whatsAppAccountWid ?? account.wid ?? account.whatsAppAccountFormattedPhoneNumber ?? 'Not linked'}
    >
      <SessionLinkingPanel
        account={account}
        transportProviders={props.transportProviders}
        linkState={linkState}
        refreshKey={props.refreshKey}
        onAuthLost={props.onAuthLost}
        onChanged={props.onChanged}
      />
    </EntityWorkspace>
  );
}

function SessionLinkingPanel(props: {
  account: WhatsAppSessionGroup;
  transportProviders: TransportProviderMetadata[];
  linkState: AsyncState<WhatsAppSessionLinkState>;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [featureSetupOpen, setFeatureSetupOpen] = useState<Record<string, boolean>>({});
  const accountPrimaryProviderId = primaryProviderIdForAccount(props.account);
  const [primaryProviderDraft, setPrimaryProviderDraft] = useState(accountPrimaryProviderId);

  useEffect(() => {
    const active = props.linkState.data?.session?.active;
    if (!active) return;
    const timer = window.setInterval(() => props.linkState.reload(), 2500);
    return () => window.clearInterval(timer);
  }, [props.linkState, props.linkState.data?.session?.active]);

  useEffect(() => {
    setFeatureSetupOpen({});
  }, [props.account.whatsAppSessionId]);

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

  const requestProviderPairingCode = async (
    providerId: LinkableTransportProviderId,
    phoneNumber: string,
    sessionActive: boolean
  ): Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void> => {
    let stopRunningRuntime = false;
    if (!sessionActive && props.account.runningRuntimes > 0) {
      stopRunningRuntime = await confirmExternalLinkerRuntimeStop(providerId, 'request a pairing code');
      if (!stopRunningRuntime) {
        return { canceled: true };
      }
    }
    await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
      method: 'POST',
      bodyJson: {
        providerId,
        primaryProviderId,
        phoneNumber,
        ...(props.account.whatsAppAccountId ? { whatsAppAccountId: props.account.whatsAppAccountId } : {}),
        ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
      }
    });
    props.linkState.reload();
    return {};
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
        const secondaryProviders = providers.filter((provider) => provider.providerId !== primaryProvider.providerId && providerShouldRenderAsSecondary(provider));
        const linked = primaryProvider.linked || Boolean(primaryProvider.userWid);
        const stale = !linked && isStaleLinkSession(data.session);
        const canCancel = data.session?.active && data.session.state !== 'UNLINKING';
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <PrimaryWhatsAppLinkPanel
              account={props.account}
              session={data}
              provider={primaryProvider}
              primaryProviderId={primaryProviderId}
              transportProviders={props.transportProviders}
              accountPhoneNumber={props.account.whatsAppAccountPhoneNumber}
              stale={stale}
              canCancel={canCancel}
              onPrimaryProviderChange={(providerId) => setPrimaryProviderDraft(normalizeProviderId(providerId))}
              onCancelLinking={cancelLinking}
              onRefresh={refresh}
              onStartLink={() => startProviderLink(primaryProvider.providerId)}
              onUnlinkProvider={() => unlinkProvider(primaryProvider.providerId)}
              onRequestPairingCode={(phoneNumber) => requestProviderPairingCode(primaryProvider.providerId, phoneNumber, data.session.active)}
            />
            <SecondaryProvidersPanel
              session={data}
              providers={secondaryProviders}
              transportProviders={props.transportProviders}
              accountPhoneNumber={props.account.whatsAppAccountPhoneNumber}
              stale={stale}
              setupOpen={featureSetupOpen}
              canCancel={canCancel}
              onOpenSetup={(providerId) => setFeatureSetupOpen((current) => ({ ...current, [providerId]: true }))}
              onCloseSetup={(providerId) => setFeatureSetupOpen((current) => ({ ...current, [providerId]: false }))}
              onCancelLinking={cancelLinking}
              onRefresh={refresh}
              onStartLink={startProviderLink}
              onUnlinkProvider={unlinkProvider}
              onRequestPairingCode={(providerId, phoneNumber) => requestProviderPairingCode(providerId, phoneNumber, data.session.active)}
            />
            {data.session?.lastError && !stale && !linked ? <Alert type="error" showIcon message={data.session.lastError} /> : null}
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function PrimaryWhatsAppLinkPanel(props: {
  account: WhatsAppSessionGroup;
  session: WhatsAppSessionLinkState;
  provider: WhatsAppSessionProviderLinkState;
  primaryProviderId: string;
  transportProviders: TransportProviderMetadata[];
  accountPhoneNumber: string | null;
  stale: boolean;
  canCancel: boolean;
  onPrimaryProviderChange: (providerId: string) => void;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onStartLink: () => Promise<void>;
  onUnlinkProvider: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const linked = providerIsConfirmedLinked(props.provider);
  const providerActive = props.provider.active;
  const providerWid = props.provider.userWid ?? props.session.session.wid;
  const providerLabel = transportProviderLabel(props.provider.providerId, props.transportProviders);
  return (
    <Card
      title="Primary Provider"
      size="small"
      extra={<StatusTag value={providerStatusLabel(props.provider.status)} positive={['linked']} negative={['unlinked', 'unlinking']} />}
    >
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Primary Provider">
            <Select
              className="full-width"
              showSearch
              optionFilterProp="label"
              value={props.primaryProviderId}
              options={primaryProviderOptions(props.transportProviders, props.primaryProviderId)}
              onChange={props.onPrimaryProviderChange}
            />
          </Descriptions.Item>
          <Descriptions.Item label="Account">{props.account.displayLabel}</Descriptions.Item>
          <Descriptions.Item label="WhatsApp WID">{linked && providerWid ? providerWid : 'Not linked'}</Descriptions.Item>
          <Descriptions.Item label="Last ready">{props.session.session.readyAt ?? 'Never'}</Descriptions.Item>
          {providerActive ? <Descriptions.Item label="Last QR">{props.session.session.lastQrAt ?? 'Unset'}</Descriptions.Item> : null}
        </Descriptions>
        {props.stale ? (
          <Alert
            type="warning"
            showIcon
            message="This account link is not running."
            description={props.session.session.lastError ?? 'Start linking again to request a fresh WhatsApp QR code.'}
          />
        ) : null}
        {props.provider.status === 'saved_credentials' && !linked ? (
          <Alert
            type="warning"
            showIcon
            message={`${providerLabel} has saved credentials but is not confirmed connected.`}
            description="The live runtime provider must be ready before this provider is treated as linked. Request a new pairing code to replace stale credentials."
          />
        ) : null}
        {linked && !providerActive ? (
          <>
            <Alert type="success" showIcon message="Primary WhatsApp account is linked." />
            <Space wrap>
              <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
              {props.provider.canUnlink ? (
                <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>Unlink account</Button>
              ) : null}
            </Space>
          </>
        ) : null}
        {!linked && !providerActive ? (
          <Space wrap>
            {props.provider.canLink ? (
              <Button type="primary" icon={<Play size={15} />} onClick={() => void props.onStartLink()}>Start linking</Button>
            ) : null}
            <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
          </Space>
        ) : null}
        {providerActive ? (
          <ActiveLinkingPanel
            title="Primary account linking"
            provider={props.provider}
            qrCode={qrCodeForProvider(props.session.session.qrCode, props.provider.providerId)}
            pairingCode={pairingCodeForProvider(props.session.session.pairingCode, props.provider.providerId)}
            stale={props.stale}
            canCancel={props.canCancel}
            qrEmptyDescription="Waiting for WhatsApp QR update"
            successMessage={`${providerLabel} pairing code requested.`}
            phoneNumber={props.accountPhoneNumber}
            onCancelLinking={props.onCancelLinking}
            onRefresh={props.onRefresh}
            onRequestPairingCode={props.onRequestPairingCode}
          />
        ) : null}
      </Space>
    </Card>
  );
}

function SecondaryProvidersPanel(props: {
  session: WhatsAppSessionLinkState;
  providers: WhatsAppSessionProviderLinkState[];
  transportProviders: TransportProviderMetadata[];
  accountPhoneNumber: string | null;
  stale: boolean;
  setupOpen: Record<string, boolean>;
  canCancel: boolean;
  onOpenSetup: (providerId: LinkableTransportProviderId) => void;
  onCloseSetup: (providerId: LinkableTransportProviderId) => void;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onStartLink: (providerId: LinkableTransportProviderId) => Promise<void>;
  onUnlinkProvider: (providerId: LinkableTransportProviderId) => void;
  onRequestPairingCode: (providerId: LinkableTransportProviderId, phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const activeProvider = props.providers.find((provider) => provider.active)
    ?? props.providers.find((provider) => props.setupOpen[provider.providerId]);
  const setupQrCode = activeProvider ? qrCodeForProvider(props.session.session.qrCode, activeProvider.providerId) : null;
  return (
    <Card title="Secondary Providers" size="small">
      <Space direction="vertical" size="middle" className="full-width">
        <Table
          className="secondary-providers-table"
          size="small"
          rowKey="providerId"
          pagination={false}
          tableLayout="fixed"
          dataSource={props.providers}
          columns={[
            {
              title: 'Type',
              key: 'type',
              width: 92,
              className: 'provider-type-cell',
              render: (_value, provider) => providerTypeLabel(provider.providerId, props.transportProviders)
            },
            {
              title: 'Provider',
              key: 'provider',
              width: 150,
              className: 'provider-name-cell',
              render: (_value, provider) => transportProviderLabel(provider.providerId, props.transportProviders)
            },
            {
              title: 'Features',
              key: 'features',
              className: 'provider-features-cell',
              render: (_value, provider) => featureListLabel(provider.effectiveFeatures ?? [])
            },
            {
              title: 'State',
              key: 'state',
              width: 94,
              className: 'provider-state-cell',
              render: (_value, provider) => (
                <StatusTag
                  value={providerStatusLabel(provider.status)}
                  positive={['linked', 'on demand']}
                  negative={['unlinked', 'unlinking']}
                />
              )
            },
            {
              title: '',
              key: 'actions',
              width: 150,
              className: 'provider-actions-cell',
              render: (_value, provider) => (
                <Space size={4} wrap>
                  {provider.linked && !provider.active ? (
                    <>
                      <Button size="small" icon={<RefreshCw size={14} />} onClick={props.onRefresh}>Refresh</Button>
                      {provider.canUnlink ? (
                        <Button size="small" danger icon={<ShieldAlert size={14} />} onClick={() => props.onUnlinkProvider(provider.providerId)}>Unlink</Button>
                      ) : null}
                    </>
                  ) : null}
                  {!provider.linked && !provider.active ? (
                    <>
                      <Button size="small" icon={<Play size={14} />} onClick={() => props.onOpenSetup(provider.providerId)}>Set up</Button>
                      <Button size="small" icon={<RefreshCw size={14} />} onClick={props.onRefresh}>Refresh</Button>
                    </>
                  ) : null}
                </Space>
              )
            }
          ]}
        />
        {activeProvider && !activeProvider.linked && !activeProvider.active && props.setupOpen[activeProvider.providerId] ? (
          <Space direction="vertical" size="middle" className="full-width">
            <div className="provider-link-qr">
              {setupQrCode?.matrix?.length && !props.stale
                ? <QrMatrixCanvas matrix={setupQrCode.matrix} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="Waiting for WhatsApp QR update" />}
            </div>
            <PairingCodeRequestForm
              id={`session:${props.session.session.whatsAppSessionId}:${activeProvider.providerId}:setup`}
              pairingCode={pairingCodeForProvider(props.session.session.pairingCode, activeProvider.providerId)}
              successMessage={`${transportProviderLabel(activeProvider.providerId, props.transportProviders)} pairing code requested.`}
              phoneNumber={props.accountPhoneNumber}
              onRequestPairingCode={(phoneNumber) => props.onRequestPairingCode(activeProvider.providerId, phoneNumber)}
            />
            <Space wrap>
              {activeProvider.canLink ? (
                <Button icon={<Play size={15} />} onClick={() => void props.onStartLink(activeProvider.providerId)}>
                  Start linking
                </Button>
              ) : null}
              <Button onClick={() => props.onCloseSetup(activeProvider.providerId)}>Cancel setup</Button>
            </Space>
          </Space>
        ) : null}
        {activeProvider?.active ? (
          <ActiveLinkingPanel
            title={`${transportProviderLabel(activeProvider.providerId, props.transportProviders)} linking`}
            provider={activeProvider}
            qrCode={qrCodeForProvider(props.session.session.qrCode, activeProvider.providerId)}
            pairingCode={pairingCodeForProvider(props.session.session.pairingCode, activeProvider.providerId)}
            stale={props.stale}
            canCancel={props.canCancel}
            qrEmptyDescription="Waiting for WhatsApp QR update"
            successMessage={`${transportProviderLabel(activeProvider.providerId, props.transportProviders)} pairing code requested.`}
            phoneNumber={props.accountPhoneNumber}
            onCancelLinking={props.onCancelLinking}
            onRefresh={props.onRefresh}
            onRequestPairingCode={(phoneNumber) => props.onRequestPairingCode(activeProvider.providerId, phoneNumber)}
          />
        ) : null}
      </Space>
    </Card>
  );
}

function ActiveLinkingPanel(props: {
  title: string;
  provider: WhatsAppSessionProviderLinkState;
  qrCode?: WhatsAppQrCodeView | null | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  stale?: boolean | undefined;
  canCancel: boolean;
  qrEmptyDescription: string;
  successMessage: string;
  phoneNumber: string | null;
  onCancelLinking: () => Promise<void>;
  onRefresh: () => void;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Typography.Text strong>{props.title}</Typography.Text>
      <div className="provider-link-qr">
        {props.qrCode?.matrix?.length && !props.stale
          ? <QrMatrixCanvas matrix={props.qrCode.matrix} />
          : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.qrEmptyDescription} />}
      </div>
      <PairingCodeRequestForm
        id={`active:${props.provider.providerId}`}
        pairingCode={props.pairingCode}
        successMessage={props.successMessage}
        phoneNumber={props.phoneNumber}
        disabled={!props.provider.canRequestPairingCode}
        onRequestPairingCode={props.onRequestPairingCode}
      />
      <Space wrap>
        {props.canCancel ? (
          <Button icon={<Square size={15} />} onClick={() => void props.onCancelLinking()}>Cancel linking</Button>
        ) : null}
        <Button icon={<RefreshCw size={15} />} onClick={props.onRefresh}>Refresh</Button>
      </Space>
    </Space>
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
    },
    {
      id: 'mock',
      label: 'Mock',
      kind: 'mock',
      primaryEligible: false,
      linkable: false,
      defaultOrder: 1000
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

function primaryProviderIdForAccount(account: WhatsAppSessionGroup): SocketTransportProviderId {
  const linkedPrimary = account.providerLinks.find((link) => link.role === 'primary' && link.status === 'LINKED')?.providerId;
  const knownPrimary = account.providerLinks.find((link) => link.role === 'primary')?.providerId;
  return normalizeProviderId(linkedPrimary ?? knownPrimary);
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
  return providers.find((provider) => provider.id === providerId) ?? {
    id: providerId,
    label: providerId,
    kind: providerId === 'web' ? 'web' : 'socket',
    primaryEligible: providerId !== 'mock' && providerId !== 'web',
    linkable: providerId !== 'mock',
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
    if (provider.id === primaryProviderId || provider.kind === 'mock') {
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

function providerShouldRenderAsSecondary(provider: WhatsAppSessionProviderLinkState): boolean {
  return provider.active || Boolean(provider.effectiveFeatures?.length);
}

function providerTypeLabel(providerId: string, providers: TransportProviderMetadata[]): string {
  const kind = providerMetadataOrDefault(providerId, providers).kind;
  if (kind === 'socket') return 'Socket';
  if (kind === 'web') return 'Browser';
  return 'Other';
}

function uniqueTransportFeatures(capabilities: readonly string[]): string[] {
  return uniqueStrings(capabilities).filter((methodName) => !TRANSPORT_LIFECYCLE_METHOD_NAMES.has(methodName));
}

function uniqueStrings(values: readonly string[]): string[] {
  return values.filter((value, index, all) => value && all.indexOf(value) === index);
}

function featureListLabel(features: readonly string[]): string {
  return features.length ? features.map(featureLabel).join(', ') : 'None';
}

function featureLabel(methodName: string): string {
  return methodName
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/^./, (letter) => letter.toUpperCase());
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
  phoneNumber?: string | null | undefined;
  successMessage: string;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}): ReactElement {
  const { message } = App.useApp();
  const [phoneNumber, setPhoneNumber] = useState(props.phoneNumber ?? '');
  const [requestedCode, setRequestedCode] = useState('');
  useEffect(() => {
    setRequestedCode('');
    setPhoneNumber(props.phoneNumber ?? '');
  }, [props.id, props.phoneNumber]);
  const requestPairingCode = async () => {
    try {
      const result = await props.onRequestPairingCode(phoneNumber);
      if (result?.canceled) {
        return;
      }
      setRequestedCode(result?.code ?? '');
      message.success(props.successMessage);
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const visibleCode = requestedCode || props.pairingCode?.code || 'Unset';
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
          disabled={props.disabled || !phoneNumber.trim()}
        >
          Request code
        </Button>
      </div>
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Pairing code">{visibleCode}</Descriptions.Item>
        {props.pairingCode?.receivedAt ? <Descriptions.Item label="Received">{props.pairingCode.receivedAt}</Descriptions.Item> : null}
        {props.pairingCode?.expiresAt ? <Descriptions.Item label="Expires">{props.pairingCode.expiresAt}</Descriptions.Item> : null}
      </Descriptions>
    </Space>
  );
}

function providerStatusLabel(status: WhatsAppSessionProviderLinkState['status']): string {
  if (status === 'saved_credentials') {
    return 'saved auth';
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

function whatsAppSessionGroups(
  accounts: WhatsAppAccountSummary[],
  runtimes: AccountRuntimeState[],
  sessions: WhatsAppSessionSummary[]
): WhatsAppSessionGroup[] {
  const groups = new Map<string, WhatsAppSessionGroup>();
  for (const account of accounts) {
    const firstSessionId = account.sessionIds[0] ?? account.whatsAppAccountId;
    groups.set(account.whatsAppAccountId, {
      id: account.whatsAppAccountId,
      displayLabel: accountDisplayLabel(account.displayName, account.formattedPhoneNumber, account.wid, account.whatsAppAccountId),
      whatsAppAccountId: account.whatsAppAccountId,
      whatsAppAccountDisplayName: account.displayName,
      whatsAppAccountWid: account.wid,
      whatsAppAccountPhoneNumber: account.phoneNumber,
      whatsAppAccountFormattedPhoneNumber: account.formattedPhoneNumber,
      providerLinks: account.providerLinks,
      whatsAppSessionId: firstSessionId,
      whatsAppSessionDisplayName: account.displayName,
      wid: account.wid,
      state: null,
      lastReadyAt: account.lastReadyAt,
      sessionCount: account.sessionIds.length,
      runtimeCount: 0,
      runningRuntimes: 0,
      enabledRuntimes: 0,
      sessions: [],
      runtimes: []
    });
  }
  for (const session of sessions) {
    const groupId = session.whatsAppAccountId ?? session.whatsAppSessionId;
    const existing = groups.get(groupId);
    if (existing) {
      existing.sessions.push(session);
      existing.sessionCount = Math.max(existing.sessionCount, existing.sessions.length);
      existing.lastReadyAt = latestTimestamp(existing.lastReadyAt, session.whatsAppSessionLastReadyAt);
      existing.wid = existing.wid ?? session.whatsAppSessionWid;
      existing.state = existing.state ?? session.whatsAppSessionState;
      existing.whatsAppSessionId = existing.whatsAppSessionId || session.whatsAppSessionId;
      existing.whatsAppSessionDisplayName = existing.whatsAppSessionDisplayName ?? session.whatsAppSessionDisplayName;
      continue;
    }
    groups.set(groupId, {
      id: groupId,
      displayLabel: accountDisplayLabel(
        session.whatsAppAccountDisplayName ?? session.whatsAppSessionDisplayName,
        session.whatsAppAccountFormattedPhoneNumber,
        session.whatsAppAccountWid ?? session.whatsAppSessionWid,
        session.whatsAppSessionId
      ),
      whatsAppAccountId: session.whatsAppAccountId,
      whatsAppAccountDisplayName: session.whatsAppAccountDisplayName,
      whatsAppAccountWid: session.whatsAppAccountWid,
      whatsAppAccountPhoneNumber: session.whatsAppAccountPhoneNumber,
      whatsAppAccountFormattedPhoneNumber: session.whatsAppAccountFormattedPhoneNumber,
      providerLinks: [],
      whatsAppSessionId: session.whatsAppSessionId,
      whatsAppSessionDisplayName: session.whatsAppSessionDisplayName,
      wid: session.whatsAppSessionWid,
      state: session.whatsAppSessionState,
      lastReadyAt: session.whatsAppSessionLastReadyAt,
      sessionCount: 1,
      runtimeCount: 0,
      runningRuntimes: 0,
      enabledRuntimes: 0,
      sessions: [session],
      runtimes: []
    });
  }
  for (const runtime of runtimes) {
    const groupId = runtime.whatsAppAccountId ?? runtime.whatsAppSessionId;
    const group = groups.get(groupId);
    if (!group) {
      continue;
    }
    group.whatsAppAccountId = group.whatsAppAccountId ?? runtime.whatsAppAccountId;
    group.whatsAppAccountDisplayName = group.whatsAppAccountDisplayName ?? runtime.whatsAppAccountDisplayName;
    group.whatsAppAccountWid = group.whatsAppAccountWid ?? runtime.whatsAppAccountWid;
    group.whatsAppAccountPhoneNumber = group.whatsAppAccountPhoneNumber ?? runtime.whatsAppAccountPhoneNumber;
    group.whatsAppAccountFormattedPhoneNumber = group.whatsAppAccountFormattedPhoneNumber ?? runtime.whatsAppAccountFormattedPhoneNumber;
    group.whatsAppSessionDisplayName = group.whatsAppSessionDisplayName ?? runtime.whatsAppSessionDisplayName;
    group.wid = group.wid ?? runtime.whatsAppSessionWid;
    group.state = group.state ?? runtime.whatsAppSessionState;
    group.lastReadyAt = latestTimestamp(group.lastReadyAt, runtime.whatsAppSessionLastReadyAt);
    group.runtimeCount += 1;
    group.runningRuntimes += runtime.bot.running ? 1 : 0;
    group.enabledRuntimes += runtime.settings.enableWhatsappRuntime ? 1 : 0;
    group.runtimes.push(runtime);
    group.displayLabel = sessionGroupDisplayLabel(group);
    groups.set(groupId, group);
  }
  return [...groups.values()].map((group) => ({ ...group, displayLabel: sessionGroupDisplayLabel(group) }));
}

function sessionGroupDisplayLabel(group: WhatsAppSessionGroup): string {
  return accountDisplayLabel(
    group.whatsAppAccountDisplayName ?? group.whatsAppSessionDisplayName,
    group.whatsAppAccountFormattedPhoneNumber,
    group.whatsAppAccountWid ?? group.wid,
    group.whatsAppAccountId ?? group.whatsAppSessionId
  );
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
