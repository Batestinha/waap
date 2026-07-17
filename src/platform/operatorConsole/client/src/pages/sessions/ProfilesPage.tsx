import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Drawer, Empty, Form, Input, InputNumber, Select, Space, Switch, Tabs, Tooltip, Typography } from 'antd';
import { Play, Plus, RefreshCw, RotateCw, ShieldAlert, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StringListInput } from '../../components/SchemaForm';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import { asRecord, stringValue } from '../../components/value';
import type {
  WhatsAppSessionSummary,
  BotProfileDetail,
  BotProfileState,
  BotProfileTemplateSummary,
  LauncherState,
  LinkableTransportProviderId,
  TransportProviderStatus,
  TransportRuntimeMode,
  TransportStatusSnapshot,
  WhatsAppAccountRouteState,
  WhatsAppSessionProviderLinkState,
  WhatsAppSessionLinkState,
  WhatsappConnectionState,
  WhatsappSessionState
} from '../../types';
import { api, errorMessage } from '../../api/client';

interface WhatsAppSessionGroup {
  id: string;
  whatsAppAccountId: string | null;
  whatsAppAccountDisplayName: string | null;
  whatsAppAccountWid: string | null;
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  wid: string | null;
  state: string | null;
  lastReadyAt: string | null;
  sessionCount: number;
  profileCount: number;
  runningProfiles: number;
  enabledProfiles: number;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
}

export function ProfilesPage(props: RoutedPageProps): ReactElement {
  const { message, modal } = App.useApp();
  const state = usePageData<LauncherState>('/api/v1/profiles', props.refreshKey, props.onAuthLost);
  const mode = sessionProfileMode(props.page.rendererOptions);
  const [selectedSessionId, setSelectedSessionId] = useState('');
  const [selectedProfileId, setSelectedProfileId] = useState('');
  const [sessionWorkspaceTab, setSessionWorkspaceTab] = useState('overview');
  const [createSessionOpen, setCreateSessionOpen] = useState(false);
  const [createProfileTemplateOpen, setCreateProfileTemplateOpen] = useState(false);
  const deleteProfileTemplate = (profile: BotProfileTemplateSummary) => {
    const bindingText = `${profile.bindingCount} bot${profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete bot preset',
      content: `Unbind and delete ${profile.botProfileDisplayName ?? profile.botProfileId}? This deletes the preset and ${bindingText}. Stop any running bots first.`,
      okText: 'Unbind and delete preset',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Bot preset deleted.');
          state.reload();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <AsyncBoundary state={state}>
      {(data) => {
        const sessions = whatsAppSessionGroups(data.profiles, data.sessions ?? []);
        const selectedSession = sessions.find((session) => session.id === selectedSessionId) ?? sessions[0] ?? null;
        const profileTemplates = data.profileTemplates ?? [];
        const selectedProfileTemplate = profileTemplates.find((profile) => profile.botProfileId === selectedProfileId) ?? profileTemplates[0] ?? null;
        return (
          <>
            <WorkspaceStack>
              {mode === 'sessions' ? (
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="WhatsApp Accounts"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateSessionOpen(true)}>Link WhatsApp Account</Button>}
                    >
	                      <ResourceList
	                        rows={sessions}
	                        preferredColumns={['whatsAppAccountDisplayName', 'whatsAppAccountWid', 'sessionCount', 'profileCount', 'runningProfiles', 'enabledProfiles', 'lastReadyAt']}
	                        hiddenColumns={['id', 'profiles', 'sessions', 'whatsAppAccountId', 'whatsAppSessionId', 'whatsAppSessionDisplayName', 'wid', 'state']}
	                        onInspect={(row) => {
	                          setSelectedSessionId(stringValue(asRecord(row).id));
	                          setSessionWorkspaceTab('overview');
	                        }}
                        actions={(row) => <StatusTag value={Number(asRecord(row).runningProfiles ?? 0) > 0 ? 'running' : 'stopped'} />}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <SessionWorkspace
                      account={selectedSession}
                      allProfiles={data.profiles}
                      profileTemplates={profileTemplates}
                      activeTab={sessionWorkspaceTab}
                      onTabChange={setSessionWorkspaceTab}
                      onClose={() => {
                        setSelectedSessionId('');
                        setSessionWorkspaceTab('overview');
                      }}
                      onChanged={state.reload}
                      refreshKey={props.refreshKey}
                      onAuthLost={props.onAuthLost}
                    />
                  )}
                />
              ) : null}
              {mode === 'profiles' ? (
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="Bot Presets"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateProfileTemplateOpen(true)}>New preset</Button>}
                    >
                      <ResourceList
                        rows={profileTemplates}
                        preferredColumns={['botProfileDisplayName', 'botProfileId', 'bindingCount']}
                        onInspect={(row) => setSelectedProfileId(stringValue(asRecord(row).botProfileId))}
                        actions={(row) => {
                          const record = asRecord(row);
                          const profile: BotProfileTemplateSummary = {
                            botProfileId: stringValue(record.botProfileId),
                            botProfileDisplayName: record.botProfileDisplayName === null || record.botProfileDisplayName === undefined
                              ? null
                              : String(record.botProfileDisplayName),
                            bindingCount: Number(record.bindingCount ?? 0)
                          };
                          return (
                            <Tooltip title="Unbind bots and delete preset">
                              <Button
                                danger
                                type="text"
                                size="small"
                                icon={<Trash2 size={15} />}
                                aria-label="Unbind and delete preset"
                                onClick={() => deleteProfileTemplate(profile)}
                              />
                            </Tooltip>
                          );
                        }}
                      />
                    </EntityRail>
                  )}
                  workspace={(
                    <BotProfileWorkspace
                      botProfileId={selectedProfileTemplate?.botProfileId ?? ''}
                      sessions={data.sessions ?? []}
                      profiles={data.profiles}
                      onDeleted={() => setSelectedProfileId('')}
                      onChanged={state.reload}
                      refreshKey={props.refreshKey}
                      onAuthLost={props.onAuthLost}
                    />
                  )}
                />
              ) : null}
              <Card title="Launcher Logs">
                <pre className="log-block">{data.launcher.logs || 'No launcher logs.'}</pre>
              </Card>
            </WorkspaceStack>
            <LinkNewWhatsAppSessionDrawer
              open={createSessionOpen}
              onClose={() => setCreateSessionOpen(false)}
              onCreated={(sessionId) => {
                setCreateSessionOpen(false);
                setSelectedSessionId(sessionId);
                setSessionWorkspaceTab('linking');
                state.reload();
              }}
            />
            <CreateProfileTemplateDrawer
              open={createProfileTemplateOpen}
              sessions={data.sessions ?? []}
              profiles={data.profiles}
              onClose={() => setCreateProfileTemplateOpen(false)}
              onCreated={() => {
                setCreateProfileTemplateOpen(false);
                state.reload();
              }}
            />
          </>
        );
      }}
    </AsyncBoundary>
  );
}

function sessionProfileMode(options: Record<string, unknown> | undefined): 'sessions' | 'profiles' {
  return options?.mode === 'profiles' ? 'profiles' : 'sessions';
}

function BotProfileWorkspace(props: {
  botProfileId: string;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
  onDeleted: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement | null {
  const detailState = useOptionalPageData<BotProfileDetail>(
    props.botProfileId ? `/api/v1/profiles/templates/${encodeURIComponent(props.botProfileId)}` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const [attachSession, setAttachSession] = useState<WhatsAppSessionSummary | null>(null);
  const reload = () => {
    detailState.reload();
    props.onChanged();
  };

  if (!props.botProfileId) {
    return (
      <EntityWorkspace
        title="Bot Preset"
        emptyDescription="Select a bot preset to manage shared config."
      />
    );
  }

  return (
    <>
      <EntityWorkspace
        title={props.botProfileId || 'Bot Preset'}
        emptyDescription="Select a bot preset to manage shared config."
      >
        <AsyncBoundary state={detailState}>
          {(detail) => (
            <Tabs
              items={[
                {
                  key: 'overview',
                  label: 'Overview',
                  children: <BotProfileOverview detail={detail} />
                },
                {
                  key: 'config',
                  label: 'Configuration',
                  children: <BotProfileConfigForm detail={detail} onChanged={reload} />
                },
                {
                  key: 'sessions',
                  label: 'Bots',
                  children: (
                    <BotProfileSessionsPanel
                      detail={detail}
                      onAttach={setAttachSession}
                      onChanged={reload}
                    />
                  )
                },
                {
                  key: 'danger',
                  label: 'Danger Zone',
                  children: (
                    <BotProfileDangerZone
                      profile={detail.profile}
                      onChanged={() => {
                        reload();
                        props.onDeleted();
                      }}
                    />
                  )
                }
              ]}
            />
          )}
        </AsyncBoundary>
      </EntityWorkspace>
      <AttachSessionToProfileDrawer
        profile={detailState.data ?? null}
        account={attachSession}
        profiles={props.profiles}
        open={Boolean(attachSession)}
        onClose={() => setAttachSession(null)}
        onCreated={() => {
          setAttachSession(null);
          reload();
        }}
      />
    </>
  );
}

function BotProfileOverview(props: { detail: BotProfileDetail }): ReactElement {
  const { profile, attachedProfiles, availableSessions } = props.detail;
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert
        type="info"
        showIcon
        message="Bot preset config is shared by every attached bot."
      />
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Preset">{profile.botProfileDisplayName ?? profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Preset ID">{profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Attached bots">{attachedProfiles.length}</Descriptions.Item>
        <Descriptions.Item label="Available accounts">{availableSessions.length}</Descriptions.Item>
      </Descriptions>
    </Space>
  );
}

function BotProfileConfigForm(props: { detail: BotProfileDetail; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  useEffect(() => {
    form.setFieldsValue({
      botProfileDisplayName: props.detail.config.botProfileDisplayName ?? '',
      settings: props.detail.config.settings
    });
  }, [form, props.detail]);
  return (
    <Form
      form={form}
      layout="vertical"
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(props.detail.profile.botProfileId)}/config`, {
            method: 'PATCH',
            bodyJson: {
              botProfileDisplayName: values.botProfileDisplayName || null,
              settings: normalizedSharedSettings(values.settings)
            }
          });
          message.success('Bot preset config saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Alert
        type="warning"
        showIcon
        message="Changes apply to every bot using this preset."
      />
      <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
      <SharedProfileSettingsFields />
      <Button type="primary" htmlType="submit">Save preset config</Button>
    </Form>
  );
}

function BotProfileSessionsPanel(props: {
  detail: BotProfileDetail;
  onAttach: (session: WhatsAppSessionSummary) => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const detach = (profile: BotProfileState) => {
    const sessionName = profile.whatsAppSessionDisplayName ?? profile.whatsAppSessionId;
    modal.confirm({
      title: profile.bot.running ? 'Stop and detach bot' : 'Detach bot',
      content: profile.bot.running
        ? `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This bot is running, so the console will stop it before deleting it.`
        : `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This deletes only the bot deployment.`,
      okText: profile.bot.running ? 'Stop and detach' : 'Detach bot',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}`, {
            method: 'DELETE',
            bodyJson: { stopRunningRuntime: profile.bot.running }
          });
          message.success('Bot detached from preset.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Attached Bots">
        <ResourceList
          rows={props.detail.attachedProfiles}
          preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionWid', 'whatsAppSessionState', 'runtimeBindingDisplayName', 'runtimeBindingId', 'envFile', 'appPort']}
          hiddenColumns={['logs', 'settings', 'whatsappSession', 'runtimeStatus', 'runtimeStatusError']}
          actions={(row) => {
            const profile = row as BotProfileState;
            return (
              <Space size={4}>
                <StatusTag value={profile.bot.running ? 'running' : 'stopped'} />
                <Button danger size="small" onClick={() => detach(profile)}>{profile.bot.running ? 'Stop and detach' : 'Detach'}</Button>
              </Space>
            );
          }}
        />
        {!props.detail.attachedProfiles.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bots use this preset" /> : null}
      </Card>
      <Card title="Available WhatsApp Accounts">
        <ResourceList
          rows={props.detail.availableSessions}
          preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionWid', 'whatsAppSessionState', 'whatsAppSessionLastReadyAt']}
          actions={(row) => (
            <Button size="small" type="primary" onClick={() => props.onAttach(row as WhatsAppSessionSummary)}>Attach</Button>
          )}
        />
        {!props.detail.availableSessions.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No unattached WhatsApp accounts" /> : null}
      </Card>
    </Space>
  );
}

function BotProfileDangerZone(props: {
  profile: BotProfileTemplateSummary;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const deleteProfile = () => {
    const bindingText = `${props.profile.bindingCount} bot${props.profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete bot preset',
      content: `Unbind and delete ${props.profile.botProfileDisplayName ?? props.profile.botProfileId}? This deletes the preset and ${bindingText}. Stop any running bots first.`,
      okText: 'Unbind and delete preset',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(props.profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Bot preset deleted.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Deleting a bot preset removes the preset and its attached bots." />
      <Button danger icon={<Trash2 size={15} />} onClick={deleteProfile}>Unbind and delete preset</Button>
    </Space>
  );
}

function SessionWorkspace(props: {
  account: WhatsAppSessionGroup | null;
  allProfiles: BotProfileState[];
  profileTemplates: BotProfileTemplateSummary[];
  activeTab: string;
  onTabChange: (tab: string) => void;
  onClose: () => void;
  onChanged: () => void;
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement | null {
  const account = props.account;
  const [selectedEnvFile, setSelectedEnvFile] = useState('');
  const [createProfileOpen, setCreateProfileOpen] = useState(false);
  const selectedProfile = useMemo(() => {
    if (!account) return null;
    return account.profiles.find((profile) => profile.envFile === selectedEnvFile)
      ?? account.profiles.find((profile) => profile.bot.running)
      ?? account.profiles[0]
      ?? null;
  }, [account, selectedEnvFile]);

  useEffect(() => {
    setSelectedEnvFile('');
  }, [account?.whatsAppSessionId]);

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
    <>
	      <EntityWorkspace
	        title={account.whatsAppAccountDisplayName ?? account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}
	        description={account.whatsAppAccountWid ?? account.wid ?? 'Not linked'}
	      >
        <Tabs
          activeKey={props.activeTab}
          onChange={props.onTabChange}
          items={[
            {
              key: 'overview',
              label: 'Overview',
              children: (
                <Space direction="vertical" size="large" className="full-width">
	                  <Descriptions bordered size="small" column={1}>
	                    <Descriptions.Item label="Account">{account.whatsAppAccountDisplayName ?? account.whatsAppSessionDisplayName ?? account.id}</Descriptions.Item>
	                    <Descriptions.Item label="Account ID">{account.whatsAppAccountId ?? 'Pending link'}</Descriptions.Item>
	                    <Descriptions.Item label="WhatsApp WID">{account.whatsAppAccountWid ?? account.wid ?? 'Not linked'}</Descriptions.Item>
	                    <Descriptions.Item label="Linked device sessions">{account.sessionCount}</Descriptions.Item>
	                    <Descriptions.Item label="Bots">{account.profileCount}</Descriptions.Item>
	                    <Descriptions.Item label="Running bots">{account.runningProfiles}</Descriptions.Item>
	                    <Descriptions.Item label="Last ready">{account.lastReadyAt ?? 'Never'}</Descriptions.Item>
	                  </Descriptions>
	                  <ResourceList
	                    rows={account.sessions}
	                    preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionRole', 'whatsAppSessionState', 'whatsAppSessionLastReadyAt']}
	                    hiddenColumns={['whatsAppAccountId', 'whatsAppAccountDisplayName', 'whatsAppAccountWid']}
	                  />
	                  <SessionStatusPanel session={selectedProfile?.whatsappSession} />
	                </Space>
              )
            },
            {
              key: 'linking',
              label: 'WhatsApp Link',
              children: (
                <SessionLinkingPanel
                  account={account}
                  selectedProfile={selectedProfile}
                  linkState={linkState}
                  refreshKey={props.refreshKey}
                  onAuthLost={props.onAuthLost}
                  onChanged={props.onChanged}
                />
	              )
	            },
	            {
	              key: 'routing',
	              label: 'Routing',
	              children: (
	                <AccountRoutingPanel
	                  account={account}
	                  profileTemplates={props.profileTemplates}
	                  refreshKey={props.refreshKey}
	                  onAuthLost={props.onAuthLost}
	                />
	              )
	            },
	            {
	              key: 'profiles',
              label: 'Bots',
              children: (
                <Space direction="vertical" size="large" className="full-width">
                  <Button icon={<Plus size={15} />} onClick={() => setCreateProfileOpen(true)}>Attach preset</Button>
                  <ResourceList
                    rows={account.profiles}
                    preferredColumns={['runtimeBindingDisplayName', 'runtimeBindingId', 'botProfileDisplayName', 'botProfileId', 'envFile', 'appPort', 'appBaseUrl']}
                    actions={(row) => (
                      <Space size={4}>
                        <Button size="small" onClick={() => setSelectedEnvFile(stringValue(asRecord(row).envFile))}>Select</Button>
                      </Space>
                    )}
                  />
                </Space>
              )
            },
            {
              key: 'names',
              label: 'Names',
              children: selectedProfile
                ? <ProfileIdentityForm profile={selectedProfile} onChanged={props.onChanged} />
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bot selected" />
            },
            {
              key: 'logs',
              label: 'Logs',
              children: <pre className="log-block">{selectedProfile?.logs || 'No bot logs.'}</pre>
            },
            {
              key: 'danger',
              label: 'Danger Zone',
              children: (
                <DangerZone
                  account={account}
                  profile={selectedProfile}
                  linkState={linkState.data}
                  onChanged={() => {
                    linkState.reload();
                    props.onChanged();
                  }}
                  onClose={props.onClose}
                />
              )
            }
          ]}
        />
      </EntityWorkspace>
      <AttachProfileDrawer
        account={account}
        profiles={props.allProfiles}
        profileTemplates={props.profileTemplates}
        open={createProfileOpen}
        onClose={() => setCreateProfileOpen(false)}
        onCreated={() => {
          setCreateProfileOpen(false);
          props.onChanged();
        }}
      />
    </>
  );
}

function SessionLinkingPanel(props: {
  account: WhatsAppSessionGroup;
  selectedProfile: BotProfileState | null;
  linkState: AsyncState<WhatsAppSessionLinkState>;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();

  useEffect(() => {
    const active = props.linkState.data?.session?.active;
    if (!active) return;
    const timer = window.setInterval(() => props.linkState.reload(), 2500);
    return () => window.clearInterval(timer);
  }, [props.linkState, props.linkState.data?.session?.active]);

  const refresh = () => {
    props.linkState.reload();
    props.onChanged();
  };

  const confirmRuntimeStop = (providerId: LinkableTransportProviderId, action: string): Promise<boolean> => new Promise((resolve) => {
    modal.confirm({
      title: `Stop bot and ${action}?`,
      content: `${transportProviderLabel(providerId)} linking requires exclusive access to this WhatsApp session. The running bot will be stopped first.`,
      okText: `Stop bot and ${action}`,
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
          ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
        }
      });
      message.success(`${transportProviderLabel(providerId)} link started.`);
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const startProviderLink = async (providerId: LinkableTransportProviderId) => {
    if (props.account.runningProfiles > 0) {
      if (await confirmRuntimeStop(providerId, 'start linking')) {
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

  const unlinkProvider = (providerId: 'web' | 'whatsmeow') => {
    const providerLabel = transportProviderLabel(providerId);
    modal.confirm({
      title: `Unlink ${providerLabel}?`,
      content: providerId === 'whatsmeow'
        ? 'This logs out the whatsmeow primary transport and clears the account WID. Bots using this account will be stopped first if they are running.'
        : 'This logs out only the WhatsApp Web feature provider. The whatsmeow primary transport remains linked.',
      okText: `Unlink ${providerLabel}`,
      okButtonProps: { danger: true },
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/providers/${providerId}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, stopRunningRuntime: props.account.runningProfiles > 0 }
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
        const linked = Boolean(data.session.wid);
        const stale = !linked && isStaleLinkSession(data.session);
        const canCancel = data.session?.active && data.session.state !== 'UNLINKING';
        const providers = providerLinkRows(data.session);
        return (
          <Space direction="vertical" size="large" className="full-width whatsapp-link-panel">
            <Descriptions bordered size="small" column={1}>
              <Descriptions.Item label="Account">{data.session.displayName ?? data.session.whatsAppSessionId}</Descriptions.Item>
              <Descriptions.Item label="WhatsApp WID">{linked ? data.session.wid : 'Not linked'}</Descriptions.Item>
              <Descriptions.Item label="Link status"><StatusTag value={linkStatusLabel(data)} /></Descriptions.Item>
              <Descriptions.Item label="Last QR">{data.session?.lastQrAt ?? 'Unset'}</Descriptions.Item>
              <Descriptions.Item label="Pairing code expires">{data.session?.pairingCode?.expiresAt ?? 'Unset'}</Descriptions.Item>
            </Descriptions>
            {stale ? (
              <Alert
                type="warning"
                showIcon
                message="This account link is not running."
                description={data.session?.lastError ?? 'Start linking again to request a fresh WhatsApp QR code.'}
              />
            ) : null}
            <Space wrap>
              {canCancel ? (
                <Button onClick={() => void cancelLinking()}>Cancel active linking</Button>
              ) : null}
              <Button icon={<RefreshCw size={15} />} onClick={refresh}>Refresh</Button>
            </Space>
            {linked ? (
              <Alert
                type="success"
                showIcon
                message="Primary WhatsApp account is linked."
                description="Provider rows below show the primary whatsmeow device and the WhatsApp Web feature-provider credentials separately."
              />
            ) : null}
            <WhatsAppLinkCredentialPanels
              stale={stale}
              providers={providers.map((provider) => ({
                provider,
                id: `session:${props.account.whatsAppSessionId}:${provider.providerId}`,
                title: `${transportProviderLabel(provider.providerId)} link`,
                qrCode: qrCodeForProvider(data.session?.qrCode, provider.providerId),
                qrEmptyDescription: provider.active ? 'Waiting for WhatsApp QR update' : 'Start linking to request a fresh QR code.',
                pairingCode: pairingCodeForProvider(data.session?.pairingCode, provider.providerId),
                successMessage: `${transportProviderLabel(provider.providerId)} pairing code requested.`,
                onStartLink: () => startProviderLink(provider.providerId),
                onUnlinkProvider: () => unlinkProvider(provider.providerId),
                onRequestPairingCode: async (phoneNumber) => {
                  let stopRunningRuntime = false;
                  if (!data.session.active && props.account.runningProfiles > 0) {
                    stopRunningRuntime = await confirmRuntimeStop(provider.providerId, 'request a pairing code');
                    if (!stopRunningRuntime) {
                      return { canceled: true };
                    }
                  }
                  await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
                    method: 'POST',
                    bodyJson: {
                      providerId: provider.providerId,
                      phoneNumber,
                      ...(stopRunningRuntime ? { stopRunningRuntime: true } : {})
                    }
                  });
                  props.linkState.reload();
                  return {};
                }
              }))}
            />
            {data.session?.lastError && !stale && !linked ? <Alert type="error" showIcon message={data.session.lastError} /> : null}
            <SelectedProfileLinkPanel
              profile={props.selectedProfile}
              refreshKey={props.refreshKey}
              onAuthLost={props.onAuthLost}
              onChanged={props.onChanged}
            />
            <Card title="Linker Logs" size="small">
              <pre className="log-block">{data.session?.logs || 'No linker logs.'}</pre>
            </Card>
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function AccountRoutingPanel(props: {
  account: WhatsAppSessionGroup;
  profileTemplates: BotProfileTemplateSummary[];
  refreshKey: number;
  onAuthLost: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [form] = Form.useForm();
  const kind = Form.useWatch('kind', form) as string | undefined;
  const accountId = props.account.whatsAppAccountId;
  const routeState = useOptionalPageData<{ routes: WhatsAppAccountRouteState[] }>(
    accountId ? `/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes` : null,
    props.refreshKey,
    props.onAuthLost
  );
  const profileOptions = props.profileTemplates.map((profile) => ({
    value: profile.botProfileId,
    label: profile.botProfileDisplayName ?? profile.botProfileId
  }));
  const reload = () => routeState.reload();
  const deleteRoute = (route: WhatsAppAccountRouteState) => {
    if (!accountId) return;
    modal.confirm({
      title: 'Delete route',
      content: `Delete ${routeLabel(route)}?`,
      okText: 'Delete route',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes/${encodeURIComponent(route.id)}`, { method: 'DELETE' });
          message.success('Route deleted.');
          reload();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  if (!accountId) {
    return (
      <Alert
        type="info"
        showIcon
        message="Routes are available after this linked-device session has a WhatsApp WID."
      />
    );
  }

  return (
    <AsyncBoundary state={routeState}>
      {(data) => (
        <Space direction="vertical" size="large" className="full-width">
          <Alert
            type="info"
            showIcon
            message="Routes decide which bot preset handles account traffic seen by every linked device."
          />
          <Card title="Routes" size="small">
            <ResourceList
              rows={data.routes}
              preferredColumns={['kind', 'matchValue', 'botProfileDisplayName', 'botProfileId', 'scopeName', 'scopeId', 'priority', 'enabled']}
              hiddenColumns={['id', 'whatsAppAccountId', 'createdAt', 'updatedAt']}
              actions={(row) => (
                <Button danger size="small" icon={<Trash2 size={15} />} onClick={() => deleteRoute(row as WhatsAppAccountRouteState)}>
                  Delete
                </Button>
              )}
            />
            {!data.routes.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No routes configured" /> : null}
          </Card>
          <Card title="Add or Update Route" size="small">
            <Form
              form={form}
              layout="vertical"
              initialValues={{
                kind: 'DEFAULT',
                matchValue: '',
                botProfileId: props.profileTemplates[0]?.botProfileId,
                scopeId: '',
                enabled: true,
                priority: 100
              }}
              onFinish={async (values) => {
                try {
                  await api(`/api/v1/whatsapp-accounts/${encodeURIComponent(accountId)}/routes`, {
                    method: 'POST',
                    bodyJson: values
                  });
                  message.success('Route saved.');
                  form.setFieldsValue({ matchValue: '', scopeId: '', enabled: true, priority: 100 });
                  reload();
                } catch (error) {
                  message.error(errorMessage(error));
                }
              }}
            >
              <Form.Item name="kind" label="Route type" rules={[{ required: true }]}>
                <Select
                  options={[
                    { value: 'DEFAULT', label: 'Default' },
                    { value: 'CHAT', label: 'Chat or group' },
                    { value: 'COMMAND_PREFIX', label: 'Command prefix' }
                  ]}
                />
              </Form.Item>
              {kind && kind !== 'DEFAULT' ? (
                <Form.Item
                  name="matchValue"
                  label={kind === 'CHAT' ? 'Chat ID' : 'Command prefix'}
                  rules={[{ required: true }]}
                >
                  <Input placeholder={kind === 'CHAT' ? '120363...@g.us or 351...@c.us' : '/gallery'} />
                </Form.Item>
              ) : null}
              <Form.Item name="botProfileId" label="Bot preset" rules={[{ required: true }]}>
                <Select showSearch options={profileOptions} optionFilterProp="label" />
              </Form.Item>
              <Form.Item name="scopeId" label="Scope ID">
                <Input />
              </Form.Item>
              <Form.Item name="priority" label="Priority" rules={[{ required: true }]}>
                <InputNumber min={1} max={100000} className="full-width" />
              </Form.Item>
              <Form.Item name="enabled" label="Enabled" valuePropName="checked">
                <Switch />
              </Form.Item>
              <Button type="primary" htmlType="submit">Save route</Button>
            </Form>
          </Card>
        </Space>
      )}
    </AsyncBoundary>
  );
}

function LinkNewWhatsAppSessionDrawer(props: {
  open: boolean;
  onClose: () => void;
  onCreated: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const displayName = Form.useWatch('displayName', form) as string | undefined;
  const canStartLinking = Boolean(displayName?.trim());

  return (
    <Drawer title="Link WhatsApp Account" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          displayName: ''
        }}
        onFinish={async (values) => {
          try {
            const linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
              method: 'POST',
              bodyJson: { displayName: values.displayName }
            });
            message.success('WhatsApp linking started. A stopped bot will be created after the account links.');
            props.onCreated(linked.session.whatsAppSessionId);
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="displayName" label="Bot name" rules={[{ required: true }]}><Input /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!canStartLinking}>Start linking</Button>
      </Form>
    </Drawer>
  );
}

function CreateProfileTemplateDrawer(props: {
  open: boolean;
  sessions: WhatsAppSessionSummary[];
  profiles: BotProfileState[];
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const selectedSessionIds = Form.useWatch('sessionIds', form) as string[] | undefined;
  const nextPort = nextAvailablePort(props.profiles);
  return (
    <Drawer title="Create Bot Preset" open={props.open} onClose={props.onClose} width={720} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          botProfileId: '',
          botProfileDisplayName: '',
          settings: defaultSharedSettings(),
          sessionIds: [],
          firstAppPort: nextPort
        }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles/templates', {
              method: 'POST',
              bodyJson: {
                botProfileId: values.botProfileId,
                botProfileDisplayName: values.botProfileDisplayName || undefined,
                settings: normalizedSharedSettings(values.settings)
              }
            });
            const sessionIds = Array.isArray(values.sessionIds) ? values.sessionIds as string[] : [];
            const ports = nextAvailablePorts(props.profiles, sessionIds.length, Number(values.firstAppPort ?? nextPort));
            await Promise.all(sessionIds.map((sessionId, index) => {
              const session = props.sessions.find((candidate) => candidate.whatsAppSessionId === sessionId);
              return api('/api/v1/profiles', {
                method: 'POST',
                bodyJson: {
                  whatsAppSessionId: sessionId,
                  botProfileId: values.botProfileId,
                  runtimeBindingDisplayName: session?.whatsAppSessionDisplayName ?? values.botProfileDisplayName ?? values.botProfileId,
                  appPort: ports[index] ?? nextPort,
                  settings: normalizedSharedSettings(values.settings)
                }
              });
            }));
            message.success('Bot preset created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="botProfileId" label="Preset ID" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
        <SharedProfileSettingsFields />
        <Form.Item name="sessionIds" label="Attach existing WhatsApp accounts">
          <StringListInput
            mode="multiple"
            allowClear
            placeholder="Optionally attach accounts now"
            options={props.sessions.map((session) => ({
              value: session.whatsAppSessionId,
              label: `${session.whatsAppSessionDisplayName ?? session.whatsAppSessionId}${session.whatsAppSessionWid ? ` (${session.whatsAppSessionWid})` : ''}`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        {selectedSessionIds?.length ? (
          <Form.Item name="firstAppPort" label="First app port" rules={[{ required: true }]}>
            <InputNumber min={1} max={65535} className="full-width" />
          </Form.Item>
        ) : null}
        <Button type="primary" htmlType="submit">Create preset</Button>
      </Form>
    </Drawer>
  );
}

function AttachSessionToProfileDrawer(props: {
  profile: BotProfileDetail | null;
  account: WhatsAppSessionSummary | null;
  profiles: BotProfileState[];
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const nextPort = nextAvailablePort(props.profiles);
  const profile = props.profile;
  const account = props.account;
  return (
    <Drawer
      title="Attach Bot"
      open={props.open}
      onClose={props.onClose}
      width={640}
      destroyOnClose
    >
      {profile && account ? (
        <Form
          layout="vertical"
          initialValues={{
            runtimeBindingDisplayName: account.whatsAppSessionDisplayName ?? profile.profile.botProfileDisplayName ?? profile.profile.botProfileId,
            appPort: nextPort,
            settings: profile.config.settings
          }}
          onFinish={async (values) => {
            try {
              await api('/api/v1/profiles', {
                method: 'POST',
                bodyJson: {
                  whatsAppSessionId: account.whatsAppSessionId,
                  botProfileId: profile.profile.botProfileId,
                  runtimeBindingId: values.runtimeBindingId || undefined,
                  runtimeBindingDisplayName: values.runtimeBindingDisplayName || undefined,
                  appPort: values.appPort,
                  settings: normalizedSharedSettings(values.settings)
                }
              });
              message.success('Bot attached to preset.');
              props.onCreated();
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Preset">{profile.profile.botProfileDisplayName ?? profile.profile.botProfileId}</Descriptions.Item>
            <Descriptions.Item label="Account">{account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}</Descriptions.Item>
            <Descriptions.Item label="WhatsApp WID">{account.whatsAppSessionWid ?? 'Unlinked'}</Descriptions.Item>
          </Descriptions>
          <Form.Item name="runtimeBindingId" label="Bot ID"><Input /></Form.Item>
          <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
          <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
          <SharedProfileSettingsFields />
          <Button type="primary" htmlType="submit">Attach bot</Button>
        </Form>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No account selected" />}
    </Drawer>
  );
}

function AttachProfileDrawer(props: {
  account: WhatsAppSessionGroup;
  profiles: BotProfileState[];
  profileTemplates: BotProfileTemplateSummary[];
  open: boolean;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const hasProfiles = props.profileTemplates.length > 0;
  return (
    <Drawer title="Attach Preset" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        layout="vertical"
        initialValues={{
          whatsAppSessionId: props.account.whatsAppSessionId,
          botProfileId: props.profileTemplates[0]?.botProfileId,
          appPort: nextAvailablePort(props.profiles),
          settings: {
            enableWhatsappRuntime: true,
            startOnOperatorConsoleBoot: false,
            waLinkMethod: 'qr',
            waPairingPhoneNumber: '',
            waPairingCodeIntervalMs: 180000,
            waPairingCodeShowNotification: true
          }
        }}
        onFinish={async (values) => {
          try {
            await api('/api/v1/profiles', {
              method: 'POST',
              bodyJson: {
                ...values,
                whatsAppSessionId: props.account.whatsAppSessionId,
                settings: {
                  ...values.settings,
                  waLinkMethod: 'qr'
                }
              }
            });
            message.success('Preset attached.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="WhatsApp account">{props.account.whatsAppSessionDisplayName ?? props.account.whatsAppSessionId}</Descriptions.Item>
        </Descriptions>
        {!hasProfiles ? (
          <Alert
            type="info"
            showIcon
            message="Create a bot preset before attaching one to this account."
          />
        ) : null}
        <Form.Item name="botProfileId" label="Bot preset" rules={[{ required: true }]}>
          <Select
            showSearch
            disabled={!hasProfiles}
            placeholder="Select a bot preset"
            options={props.profileTemplates.map((profile) => ({
              value: profile.botProfileId,
              label: `${profile.botProfileDisplayName ?? profile.botProfileId} (${profile.bindingCount} bot${profile.bindingCount === 1 ? '' : 's'})`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        <Form.Item name="runtimeBindingId" label="Bot ID"><Input /></Form.Item>
        <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
        <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
        <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!hasProfiles}>Attach preset</Button>
      </Form>
    </Drawer>
  );
}

function ProfileIdentityForm(props: { profile: BotProfileState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  return (
    <Form
      layout="vertical"
      initialValues={{
        whatsAppSessionDisplayName: props.profile.whatsAppSessionDisplayName ?? '',
        runtimeBindingDisplayName: props.profile.runtimeBindingDisplayName ?? '',
        botProfileDisplayName: props.profile.botProfileDisplayName ?? ''
      }}
      onFinish={async (values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/names`, {
            method: 'PATCH',
            bodyJson: {
              whatsAppSessionDisplayName: values.whatsAppSessionDisplayName || null,
              runtimeBindingDisplayName: values.runtimeBindingDisplayName || null,
              botProfileDisplayName: values.botProfileDisplayName || null
            }
          });
          message.success('Names saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="whatsAppSessionDisplayName" label="Account display name"><Input /></Form.Item>
      <Form.Item name="runtimeBindingDisplayName" label="Bot display name"><Input /></Form.Item>
      <Form.Item name="botProfileDisplayName" label="Preset display name"><Input /></Form.Item>
      <Button type="primary" htmlType="submit">Save names</Button>
    </Form>
  );
}

function ProfileSettingsForm(props: { profile: BotProfileState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  return (
    <Form
      layout="vertical"
      initialValues={props.profile.settings}
      onValuesChange={async (_changed, values) => {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/settings`, {
            method: 'POST',
            bodyJson: {
              ...props.profile.settings,
              ...values,
              waLinkMethod: 'qr'
            }
          });
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Form.Item name="enableWhatsappRuntime" label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name="startOnOperatorConsoleBoot" label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
    </Form>
  );
}

function SelectedProfileLinkPanel(props: {
  profile: BotProfileState | null;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  if (!props.profile) {
    return (
      <Alert
        type="info"
        showIcon
        message="Attach a bot preset to manage runtime linking for this WhatsApp account."
      />
    );
  }
  return (
    <Space direction="vertical" size="large" className="full-width">
      <SessionRuntimeControls
        profile={props.profile}
        refreshKey={props.refreshKey}
        onAuthLost={props.onAuthLost}
        onChanged={props.onChanged}
      />
      <Card title="Bot Settings" size="small">
        <ProfileSettingsForm profile={props.profile} onChanged={props.onChanged} />
      </Card>
    </Space>
  );
}

function SessionRuntimeControls(props: {
  profile: BotProfileState;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const connectionState = useOptionalPageData<WhatsappConnectionState>(
    `/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/whatsapp-connection`,
    props.refreshKey,
    props.onAuthLost
  );
  useEffect(() => {
    if (!props.profile.bot.running) {
      return;
    }
    const timer = window.setInterval(() => connectionState.reload(), 5000);
    return () => window.clearInterval(timer);
  }, [connectionState, props.profile.bot.running]);
  const requestRuntimeAction = async (action: 'start' | 'stop' | 'restart') => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/${action}`, { method: 'POST' });
      message.success(action === 'start' ? 'Bot start requested.' : action === 'stop' ? 'Bot stop requested.' : 'Bot restart requested.');
      connectionState.reload();
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Card title="Bot Container" size="small">
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Bot">{props.profile.runtimeBindingDisplayName ?? props.profile.runtimeBindingId}</Descriptions.Item>
          <Descriptions.Item label="Preset">{props.profile.botProfileDisplayName ?? props.profile.botProfileId}</Descriptions.Item>
          <Descriptions.Item label="Env file">{props.profile.envFile}</Descriptions.Item>
          <Descriptions.Item label="Status"><StatusTag value={props.profile.bot.running ? 'running' : 'stopped'} /></Descriptions.Item>
        </Descriptions>
        <Space wrap>
          <Button type="primary" icon={<Play size={15} />} disabled={props.profile.bot.running} onClick={() => void requestRuntimeAction('start')}>
            Start bot
          </Button>
          <Button icon={<Square size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('stop')}>
            Stop
          </Button>
          <Button icon={<RotateCw size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('restart')}>
            Restart
          </Button>
        </Space>
        <AsyncBoundary state={connectionState}>
          {(connection) => (
            <RuntimeTransportStatus
              profile={props.profile}
              connection={connection}
              onPairingRequested={() => {
                connectionState.reload();
                props.onChanged();
              }}
            />
          )}
        </AsyncBoundary>
      </Space>
    </Card>
  );
}

function RuntimeTransportStatus(props: {
  profile: BotProfileState;
  connection: WhatsappConnectionState;
  onPairingRequested: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const status = props.connection.runtimeStatus;
  if (!status) {
    return (
      <Alert
        type="info"
        showIcon
        message="Runtime status unavailable"
        description={props.connection.runtimeStatusError?.message ?? 'The bot runtime is not reachable from the operator console.'}
      />
    );
  }
  const unlinkProvider = (providerId: 'web' | 'whatsmeow') => {
    const providerLabel = transportProviderLabel(providerId);
    modal.confirm({
      title: `Unlink ${providerLabel}?`,
      content: providerId === 'whatsmeow'
        ? 'This logs out the whatsmeow primary transport and clears the account WID for this bot session.'
        : 'This logs out only the WhatsApp Web feature provider. The whatsmeow primary transport remains linked.',
      okText: `Unlink ${providerLabel}`,
      okButtonProps: { danger: true },
      async onOk() {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/transport/${providerId}`, {
            method: 'DELETE',
            bodyJson: { confirm: true }
          });
          message.success(`${providerLabel} unlinked.`);
          props.onPairingRequested();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <RuntimeTransportCredentialPanels
        profile={props.profile}
        status={status}
        onPairingRequested={props.onPairingRequested}
      />
      <TransportStatusSnapshotView
        status={status.transport}
        whatsappReady={status.whatsappReady}
        runtime={status.runtime}
        onUnlinkProvider={unlinkProvider}
      />
    </Space>
  );
}

function TransportStatusSnapshotView(props: {
  status: TransportStatusSnapshot;
  whatsappReady: boolean;
  runtime: string;
  onUnlinkProvider: (providerId: 'web' | 'whatsmeow') => void;
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {props.status.fallbackActive ? (
        <Alert
          type="warning"
          showIcon
          message="Primary transport degraded"
          description={props.status.fallbackReason ?? 'The primary transport provider reported degraded status.'}
        />
      ) : null}
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Runtime">{props.runtime}</Descriptions.Item>
        <Descriptions.Item label="Transport mode"><StatusTag value={props.status.mode} positive={['mock', 'web', 'whatsmeow', 'hybrid']} /></Descriptions.Item>
        <Descriptions.Item label="Active provider">{props.status.activeProviderId ?? 'none'}</Descriptions.Item>
        <Descriptions.Item label="WhatsApp ready"><StatusTag value={props.whatsappReady ? 'ready' : 'not ready'} positive={['ready']} negative={['not ready']} /></Descriptions.Item>
      </Descriptions>
      <Space direction="vertical" size={8} className="full-width transport-provider-list">
        {props.status.components.map((component) => (
          <TransportProviderStatusRow
            key={`${component.providerId}-${component.role}`}
            component={component}
            onUnlinkProvider={props.onUnlinkProvider}
          />
        ))}
      </Space>
    </Space>
  );
}

function TransportProviderStatusRow(props: {
  component: TransportProviderStatus;
  onUnlinkProvider: (providerId: LinkableTransportProviderId) => void;
}): ReactElement {
  const component = props.component;
  const connectionLabel = component.state === 'idle'
    ? 'on demand'
    : component.connected ? 'connected' : 'not connected';
  const unlinkProviderId = isLinkableProviderId(component.providerId) ? component.providerId : null;
  return (
    <div className="transport-provider-row">
      <Space direction="vertical" size={2} className="full-width">
        <Space size={6} wrap>
          <Typography.Text strong>{transportProviderLabel(component.providerId)}</Typography.Text>
          <StatusTag value={component.role} positive={['primary', 'fallback', 'feature', 'mock']} />
          <StatusTag value={component.state} positive={['ready', 'mock', 'idle']} negative={['unavailable', 'disconnected']} />
          <StatusTag value={connectionLabel} positive={['connected', 'on demand']} negative={['not connected']} />
        </Space>
        {component.userWid ? <Typography.Text type="secondary" copyable>{component.userWid}</Typography.Text> : null}
        {component.message ? <Typography.Text type="secondary">{component.message}</Typography.Text> : null}
      </Space>
      {unlinkProviderId ? (
        <Tooltip title={`Unlink ${transportProviderLabel(unlinkProviderId)}`}>
          <Button
            danger
            icon={<ShieldAlert size={15} />}
            aria-label={`Unlink ${transportProviderLabel(unlinkProviderId)}`}
            onClick={() => props.onUnlinkProvider(unlinkProviderId)}
          >
            Unlink
          </Button>
        </Tooltip>
      ) : null}
    </div>
  );
}

function transportProviderLabel(providerId: string): string {
  if (providerId === 'web') {
    return 'WhatsApp Web feature provider';
  }
  if (providerId === 'whatsmeow') {
    return 'whatsmeow';
  }
  return 'Mock';
}

function isLinkableProviderId(providerId: string): providerId is LinkableTransportProviderId {
  return providerId === 'web' || providerId === 'whatsmeow';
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

function providerLinkRows(session: WhatsAppSessionLinkState['session']): WhatsAppSessionProviderLinkState[] {
  if (session.providers?.length) {
    return session.providers;
  }
  return [
    {
      providerId: 'whatsmeow',
      role: 'primary',
      status: session.wid ? 'linked' : 'unlinked',
      linked: Boolean(session.wid),
      active: session.active,
      canLink: !session.wid,
      canRequestPairingCode: true,
      canUnlink: Boolean(session.wid),
      ...(session.wid ? { userWid: session.wid } : {}),
      message: session.wid ? 'Primary whatsmeow device is linked.' : 'No primary whatsmeow device is linked.'
    },
    {
      providerId: 'web',
      role: 'feature',
      status: 'unlinked',
      linked: false,
      active: false,
      canLink: true,
      canRequestPairingCode: true,
      canUnlink: false,
      message: 'No saved WhatsApp Web feature-provider credentials were found.'
    }
  ];
}

function RuntimeTransportCredentialPanels(props: {
  profile: BotProfileState;
  status: NonNullable<WhatsappConnectionState['runtimeStatus']>;
  onPairingRequested: () => void;
}): ReactElement {
  const transportMode = props.status.transport.mode;
  const pairingProviders = props.status.transport.components.filter((component): component is TransportProviderStatus & { providerId: LinkableTransportProviderId } =>
    !component.ready && providerSupportsPairingCode(component.providerId, transportMode)
  );
  const showQr = !props.status.whatsappReady && Boolean(props.status.qrCode?.matrix?.length);
  if (!showQr && pairingProviders.length === 0) {
    return <></>;
  }
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {showQr ? (
        <WhatsAppQrCodePanel
          title="Runtime QR Code"
          qrCode={props.status.qrCode}
          emptyDescription="Waiting for WhatsApp QR update"
        />
      ) : null}
      {pairingProviders.map((provider) => (
        <PairingCodeRequestPanel
          key={provider.providerId}
          id={`transport:${props.profile.envFile}:${provider.providerId}`}
          title={`${transportProviderLabel(provider.providerId)} pairing code`}
          pairingCode={pairingCodeForProvider(props.status.pairingCode, provider.providerId)}
          successMessage={`${transportProviderLabel(provider.providerId)} pairing code requested.`}
          onRequestPairingCode={async (phoneNumber) => {
            const result = await api<{ result?: { code?: string | undefined } }>(
              `/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/transport/${encodeURIComponent(provider.providerId)}/pairing-code`,
              {
                method: 'POST',
                bodyJson: { phoneNumber }
              }
            );
            props.onPairingRequested();
            return { code: result.result?.code };
          }}
        />
      ))}
    </Space>
  );
}

function providerSupportsPairingCode(providerId: string, _mode: TransportRuntimeMode): boolean {
  return isLinkableProviderId(providerId);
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

interface PairingCodeRequestTarget {
  id: string;
  title: string;
  disabled?: boolean | undefined;
  disabledDescription?: string | undefined;
  statusLabel?: string | undefined;
  unlinkDisabled?: boolean | undefined;
  pairingCode?: WhatsAppPairingCodeView | null | undefined;
  successMessage: string;
  onUnlinkProvider?: (() => void) | undefined;
  onRequestPairingCode: (phoneNumber: string) => Promise<{ code?: string | undefined; canceled?: boolean | undefined } | void>;
}

function WhatsAppLinkCredentialPanels(props: {
  stale?: boolean | undefined;
  providers: ProviderLinkCredentialTarget[];
}): ReactElement {
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {props.providers.map((target) => (
        <ProviderLinkCredentialPanel key={target.id} {...target} stale={props.stale} />
      ))}
    </Space>
  );
}

interface ProviderLinkCredentialTarget extends PairingCodeRequestTarget {
  provider: WhatsAppSessionProviderLinkState;
  qrCode?: WhatsAppQrCodeView | null | undefined;
  qrEmptyDescription: string;
  onStartLink: () => void;
}

function ProviderLinkCredentialPanel(props: ProviderLinkCredentialTarget & { stale?: boolean | undefined }): ReactElement {
  const { message } = App.useApp();
  const [phoneNumber, setPhoneNumber] = useState('');
  const [requestedCode, setRequestedCode] = useState('');
  useEffect(() => {
    setRequestedCode('');
  }, [props.id]);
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
  const provider = props.provider;
  const showPairingControls = !provider.linked || provider.active;
  const visibleCode = requestedCode || props.pairingCode?.code || 'Unset';
  const showQr = Boolean(props.qrCode?.matrix?.length) || provider.active;
  return (
    <Card
      title={props.title}
      size="small"
      extra={<StatusTag value={providerStatusLabel(provider.status)} positive={['linked', 'saved auth']} negative={['unlinked', 'unlinking']} />}
    >
      <Space direction="vertical" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Provider status">{providerStatusLabel(provider.status)}</Descriptions.Item>
          <Descriptions.Item label="Role">{provider.role}</Descriptions.Item>
          {provider.userWid ? <Descriptions.Item label="WhatsApp WID"><Typography.Text copyable>{provider.userWid}</Typography.Text></Descriptions.Item> : null}
          {provider.authPath ? <Descriptions.Item label="Credential path"><Typography.Text copyable>{provider.authPath}</Typography.Text></Descriptions.Item> : null}
          {provider.message ? <Descriptions.Item label="Detail">{provider.message}</Descriptions.Item> : null}
        </Descriptions>
        {showQr ? (
          <div className="provider-link-qr">
            {props.qrCode?.matrix?.length && !props.stale
              ? <QrMatrixCanvas matrix={props.qrCode.matrix} />
              : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.qrEmptyDescription} />}
          </div>
        ) : null}
        <div className="pairing-code-request-row">
          {provider.canLink ? (
            <Button type="primary" icon={<Play size={15} />} onClick={props.onStartLink}>
              Link
            </Button>
          ) : null}
          {showPairingControls ? (
            <>
              <Input
                value={phoneNumber}
                onChange={(event) => setPhoneNumber(event.target.value)}
                placeholder="Phone number with country code"
                disabled={!provider.canRequestPairingCode}
              />
              <Button
                icon={<RefreshCw size={15} />}
                onClick={() => void requestPairingCode()}
                disabled={!provider.canRequestPairingCode || !phoneNumber.trim()}
              >
                Request code
              </Button>
            </>
          ) : null}
          {provider.canUnlink ? (
            <Button danger icon={<ShieldAlert size={15} />} onClick={props.onUnlinkProvider}>
              Unlink
            </Button>
          ) : null}
        </div>
        {showPairingControls ? (
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Pairing code">{visibleCode}</Descriptions.Item>
            {props.pairingCode?.receivedAt ? <Descriptions.Item label="Received">{props.pairingCode.receivedAt}</Descriptions.Item> : null}
            {props.pairingCode?.expiresAt ? <Descriptions.Item label="Expires">{props.pairingCode.expiresAt}</Descriptions.Item> : null}
          </Descriptions>
        ) : null}
      </Space>
    </Card>
  );
}

function providerStatusLabel(status: WhatsAppSessionProviderLinkState['status']): string {
  if (status === 'saved_credentials') {
    return 'saved auth';
  }
  return status;
}

function WhatsAppQrCodePanel(props: {
  title: string;
  qrCode?: WhatsAppQrCodeView | null | undefined;
  stale?: boolean | undefined;
  emptyDescription: string;
}): ReactElement {
  return (
    <Card title={props.title} size="small">
      {props.qrCode?.matrix?.length && !props.stale
        ? <QrMatrixCanvas matrix={props.qrCode.matrix} />
        : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.emptyDescription} />}
    </Card>
  );
}

function PairingCodeRequestPanel(props: PairingCodeRequestTarget): ReactElement {
  const { message } = App.useApp();
  const [phoneNumber, setPhoneNumber] = useState('');
  const [requestedCode, setRequestedCode] = useState('');
  useEffect(() => {
    setRequestedCode('');
  }, [props.id]);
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
    <Card title={props.title} size="small">
      <Space direction="vertical" className="full-width">
        <div className="pairing-code-request-row">
          <Input
            value={phoneNumber}
            onChange={(event) => setPhoneNumber(event.target.value)}
            placeholder="Phone number with country code"
            disabled={Boolean(props.disabled)}
          />
          <Button
            type="primary"
            icon={<RefreshCw size={15} />}
            onClick={() => void requestPairingCode()}
            disabled={props.disabled || !phoneNumber.trim()}
          >
            Request code
          </Button>
          {props.onUnlinkProvider ? (
            <Button
              danger
              icon={<ShieldAlert size={15} />}
              onClick={props.onUnlinkProvider}
              disabled={Boolean(props.unlinkDisabled)}
            >
              Unlink
            </Button>
          ) : null}
        </div>
        {props.disabledDescription ? <Typography.Text type="secondary">{props.disabledDescription}</Typography.Text> : null}
        <Descriptions bordered size="small" column={1}>
          {props.statusLabel ? <Descriptions.Item label="Provider status">{props.statusLabel}</Descriptions.Item> : null}
          <Descriptions.Item label="Pairing code">{visibleCode}</Descriptions.Item>
          {props.pairingCode?.receivedAt ? <Descriptions.Item label="Received">{props.pairingCode.receivedAt}</Descriptions.Item> : null}
          {props.pairingCode?.expiresAt ? <Descriptions.Item label="Expires">{props.pairingCode.expiresAt}</Descriptions.Item> : null}
        </Descriptions>
      </Space>
    </Card>
  );
}

function SharedProfileSettingsFields(): ReactElement {
  return (
    <>
      <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'waPairingCodeShowNotification']} label="Show pairing-code notification" valuePropName="checked"><Switch /></Form.Item>
      <Form.Item name={['settings', 'waPairingCodeIntervalMs']} label="Pairing-code interval ms">
        <InputNumber min={30000} max={600000} step={30000} className="full-width" />
      </Form.Item>
    </>
  );
}

function defaultSharedSettings(): Omit<BotProfileState['settings'], 'envExists'> {
  return {
    enableWhatsappRuntime: true,
    startOnOperatorConsoleBoot: false,
    waLinkMethod: 'qr',
    waPairingPhoneNumber: '',
    waPairingCodeShowNotification: true,
    waPairingCodeIntervalMs: 180000
  };
}

function normalizedSharedSettings(settings: Partial<BotProfileState['settings']> | undefined): Omit<BotProfileState['settings'], 'envExists'> {
  const fallback = defaultSharedSettings();
  return {
    enableWhatsappRuntime: settings?.enableWhatsappRuntime === true,
    startOnOperatorConsoleBoot: settings?.startOnOperatorConsoleBoot === true,
    waLinkMethod: 'qr',
    waPairingPhoneNumber: '',
    waPairingCodeShowNotification: settings?.waPairingCodeShowNotification !== false,
    waPairingCodeIntervalMs: Number(settings?.waPairingCodeIntervalMs) > 0
      ? Number(settings?.waPairingCodeIntervalMs)
      : fallback.waPairingCodeIntervalMs
  };
}

function DangerZone(props: {
  account: WhatsAppSessionGroup;
  profile: BotProfileState | null;
  linkState?: WhatsAppSessionLinkState | null;
  onChanged: () => void;
  onClose: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const linked = Boolean(props.account.wid);
  const activeLinking = Boolean(props.linkState?.session?.active && props.linkState.session.state !== 'UNLINKING');
  const runtimeRunning = props.account.runningProfiles > 0;
  const selectedProfile = props.profile;
  const forgetSession = () => {
    const sessionName = props.account.whatsAppSessionDisplayName ?? props.account.whatsAppSessionId;
    const bindingText = `${props.account.profileCount} bot${props.account.profileCount === 1 ? '' : 's'}`;
    const linkEffect = linked
      ? 'WhatsApp will be unlinked before the account is deleted.'
      : activeLinking
        ? 'The active account linker will be stopped first; because no WhatsApp WID is bound, deletion then happens immediately.'
        : 'No WhatsApp WID is bound, so deletion happens immediately.';
    modal.confirm({
      title: 'Forget WhatsApp account',
      content: runtimeRunning
        ? `Forget ${sessionName}? This deletes the WhatsApp account and ${bindingText}. It has ${props.account.runningProfiles} running bot${props.account.runningProfiles === 1 ? '' : 's'}; the console will stop them first. ${linkEffect}`
        : `Forget ${sessionName}? This deletes the WhatsApp account and ${bindingText}. ${linkEffect}`,
      okText: 'Forget account',
      okType: 'danger',
      async onOk() {
        try {
          const result = await api<{ deleted?: boolean; deletePending?: boolean }>(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}`, {
            method: 'DELETE',
            bodyJson: { confirm: true, stopRunningRuntime: runtimeRunning }
          });
          message.success(linked ? 'Account unlink and forget requested.' : 'Account forgotten.');
          props.onChanged();
          if (result.deleted || !linked) {
            props.onClose();
            return;
          }
          if (result.deletePending) {
            window.setTimeout(props.onChanged, 1500);
            window.setTimeout(props.onChanged, 5000);
          }
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Dangerous account and bot operations" />
      {linked ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will unlink WhatsApp first, then delete the WhatsApp account and its bots."
        />
      ) : null}
      {!linked && activeLinking ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will stop the active linker, then delete the account because no WhatsApp WID is bound."
        />
      ) : null}
      {runtimeRunning ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this account will stop running bots first."
        />
      ) : null}
      <Space wrap>
        <Button danger icon={<Trash2 size={15} />} onClick={forgetSession}>
          {runtimeRunning ? 'Stop bots and forget account' : 'Forget account'}
        </Button>
        {selectedProfile ? (
          <Button danger icon={<Trash2 size={15} />} onClick={async () => {
          try {
            await api(`/api/v1/profiles/${encodeURIComponent(selectedProfile.envFile)}`, { method: 'DELETE' });
            message.success('Bot deleted.');
            props.onChanged();
            props.onClose();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}>Delete selected bot</Button>
        ) : null}
      </Space>
    </Space>
  );
}

function SessionStatusPanel(props: { session: WhatsappSessionState | undefined }): ReactElement | null {
  const session = props.session;
  if (!session) return null;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Web auth strategy">{session.authStrategy}</Descriptions.Item>
        <Descriptions.Item label="Web auth client ID">{session.clientId}</Descriptions.Item>
        <Descriptions.Item label="Storage scope"><StatusTag value={session.storageScope} /></Descriptions.Item>
        <Descriptions.Item label="Web LocalAuth path">{session.localAuthPath ?? 'Web RemoteAuth'}</Descriptions.Item>
        <Descriptions.Item label="Recommended Web path">{session.recommendedLocalAuthPath ?? 'Web RemoteAuth'}</Descriptions.Item>
      </Descriptions>
      {session.message ? <Typography.Text type="secondary">{session.message}</Typography.Text> : null}
    </Space>
  );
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

function whatsAppSessionGroups(profiles: BotProfileState[], sessions: WhatsAppSessionSummary[]): WhatsAppSessionGroup[] {
  const groups = new Map<string, WhatsAppSessionGroup>();
  for (const session of sessions) {
    const groupId = session.whatsAppAccountId ?? session.whatsAppSessionId;
    const existing = groups.get(groupId);
    if (existing) {
      existing.sessions.push(session);
      existing.sessionCount += 1;
      existing.lastReadyAt = latestTimestamp(existing.lastReadyAt, session.whatsAppSessionLastReadyAt);
      existing.wid = existing.wid ?? session.whatsAppSessionWid;
      existing.state = existing.state ?? session.whatsAppSessionState;
      continue;
    }
    groups.set(groupId, {
      id: groupId,
      whatsAppAccountId: session.whatsAppAccountId,
      whatsAppAccountDisplayName: session.whatsAppAccountDisplayName,
      whatsAppAccountWid: session.whatsAppAccountWid,
      whatsAppSessionId: session.whatsAppSessionId,
      whatsAppSessionDisplayName: session.whatsAppSessionDisplayName,
      wid: session.whatsAppSessionWid,
      state: session.whatsAppSessionState,
      lastReadyAt: session.whatsAppSessionLastReadyAt,
      sessionCount: 1,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      sessions: [session],
      profiles: []
    });
  }
  for (const profile of profiles) {
    const groupId = profile.whatsAppAccountId ?? profile.whatsAppSessionId;
    const group = groups.get(groupId);
    if (!group) {
      continue;
    }
    group.whatsAppAccountId = group.whatsAppAccountId ?? profile.whatsAppAccountId;
    group.whatsAppAccountDisplayName = group.whatsAppAccountDisplayName ?? profile.whatsAppAccountDisplayName;
    group.whatsAppAccountWid = group.whatsAppAccountWid ?? profile.whatsAppAccountWid;
    group.whatsAppSessionDisplayName = group.whatsAppSessionDisplayName ?? profile.whatsAppSessionDisplayName;
    group.wid = group.wid ?? profile.whatsAppSessionWid;
    group.state = group.state ?? profile.whatsAppSessionState;
    group.lastReadyAt = latestTimestamp(group.lastReadyAt, profile.whatsAppSessionLastReadyAt);
    group.profileCount += 1;
    group.runningProfiles += profile.bot.running ? 1 : 0;
    group.enabledProfiles += profile.settings.enableWhatsappRuntime ? 1 : 0;
    group.profiles.push(profile);
    groups.set(groupId, group);
  }
  return [...groups.values()];
}

function latestTimestamp(left: string | null, right: string | null): string | null {
  if (!left) return right;
  if (!right) return left;
  return right > left ? right : left;
}

function linkStatusLabel(data: WhatsAppSessionLinkState): string {
  if (data.session.wid) {
    return data.session.active && data.session.state === 'UNLINKING' ? 'unlinking' : 'linked';
  }
  if (data.session.state === 'UNLINKED') return 'not linked';
  if (data.session.state === 'QR_WAITING') return 'waiting for scan';
  if (data.session.state === 'PAIRING_CODE_WAITING') return 'waiting for pairing code';
  if (isStaleLinkSession(data.session)) return `${data.session.state.toLowerCase()} stale`;
  return data.session.state;
}

function routeLabel(route: WhatsAppAccountRouteState): string {
  if (route.kind === 'DEFAULT') {
    return `default route to ${route.botProfileDisplayName ?? route.botProfileId}`;
  }
  return `${route.kind.toLowerCase()} ${route.matchValue} to ${route.botProfileDisplayName ?? route.botProfileId}`;
}

function isStaleLinkSession(session: WhatsAppSessionLinkState['session']): boolean {
  if (!session || session.active) return false;
  return ['STARTING', 'QR_WAITING', 'PAIRING_CODE_WAITING', 'UNLINKING', 'DISCONNECTED'].includes(session.state);
}

function nextAvailablePort(profiles: BotProfileState[]): number {
  return nextAvailablePorts(profiles, 1)[0] ?? 3200;
}

function nextAvailablePorts(profiles: BotProfileState[], count: number, startPort = 3200): number[] {
  const used = new Set(profiles.map((profile) => profile.appPort));
  const ports: number[] = [];
  for (let port = Math.max(1, startPort); port <= 65535 && ports.length < count; port++) {
    if (!used.has(port)) {
      ports.push(port);
    }
  }
  return ports;
}
