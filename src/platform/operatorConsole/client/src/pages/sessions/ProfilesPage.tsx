import type { ReactElement } from 'react';
import { useEffect, useMemo, useRef, useState } from 'react';
import { App, Alert, Button, Card, Descriptions, Drawer, Empty, Form, Input, InputNumber, Select, Space, Switch, Tabs, Tooltip, Typography } from 'antd';
import { Play, Plus, RefreshCw, RotateCw, Square, Trash2 } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData, usePageData } from '../../app/hooks';
import { AsyncBoundary, type AsyncState } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { StatusTag } from '../../components/StatusTag';
import { EntityRail, EntityWorkspace, WorkbenchLayout, WorkspaceStack } from '../../components/WorkbenchLayout';
import { asRecord, stringValue } from '../../components/value';
import type {
  WhatsAppSessionSummary,
  BotProfileDetail,
  BotProfileState,
  BotProfileTemplateSummary,
  LauncherState,
  WhatsAppSessionLinkState,
  WhatsappSessionState
} from '../../types';
import { api, errorMessage } from '../../api/client';

interface WhatsAppSessionGroup {
  id: string;
  whatsAppSessionId: string;
  whatsAppSessionDisplayName: string | null;
  wid: string | null;
  state: string | null;
  lastReadyAt: string | null;
  profileCount: number;
  runningProfiles: number;
  enabledProfiles: number;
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
    const bindingText = `${profile.bindingCount} runtime binding${profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete reusable bot profile',
      content: `Unbind and delete ${profile.botProfileDisplayName ?? profile.botProfileId}? This deletes the reusable profile and ${bindingText}. Stop any running bindings first.`,
      okText: 'Unbind and delete profile',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Reusable bot profile deleted.');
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
        const selectedSession = sessions.find((session) => session.whatsAppSessionId === selectedSessionId) ?? sessions[0] ?? null;
        const profileTemplates = data.profileTemplates ?? [];
        const selectedProfileTemplate = profileTemplates.find((profile) => profile.botProfileId === selectedProfileId) ?? profileTemplates[0] ?? null;
        return (
          <>
            <WorkspaceStack>
              {mode === 'sessions' ? (
                <WorkbenchLayout
                  rail={(
                    <EntityRail
                      title="WhatsApp Sessions"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateSessionOpen(true)}>Link New WhatsApp Session</Button>}
                    >
                      <ResourceList
                        rows={sessions}
                        preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'wid', 'state', 'profileCount', 'runningProfiles', 'enabledProfiles', 'lastReadyAt']}
                        hiddenColumns={['id', 'profiles']}
                        onInspect={(row) => {
                          setSelectedSessionId(stringValue(asRecord(row).whatsAppSessionId));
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
                      title="Reusable Bot Profiles"
                      extra={<Button icon={<Plus size={15} />} onClick={() => setCreateProfileTemplateOpen(true)}>New profile</Button>}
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
                            <Tooltip title="Unbind sessions and delete reusable profile">
                              <Button
                                danger
                                type="text"
                                size="small"
                                icon={<Trash2 size={15} />}
                                aria-label="Unbind and delete reusable profile"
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
              profiles={data.profiles}
              profileTemplates={profileTemplates}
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
        title="Reusable Bot Profile"
        emptyDescription="Select a reusable bot profile to manage its config and runtime bindings."
      />
    );
  }

  return (
    <>
      <EntityWorkspace
        title={props.botProfileId || 'Reusable Bot Profile'}
        emptyDescription="Select a reusable bot profile to manage its config and runtime bindings."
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
                  label: 'Runtime Bindings',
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
        message="Reusable profile config is shared by every attached WhatsApp session."
      />
      <Descriptions bordered size="small" column={1}>
        <Descriptions.Item label="Profile">{profile.botProfileDisplayName ?? profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Profile ID">{profile.botProfileId}</Descriptions.Item>
        <Descriptions.Item label="Attached sessions">{attachedProfiles.length}</Descriptions.Item>
        <Descriptions.Item label="Available sessions">{availableSessions.length}</Descriptions.Item>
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
          message.success('Reusable profile config saved.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }}
    >
      <Alert
        type="warning"
        showIcon
        message="Changes apply to every WhatsApp session attached to this reusable profile."
      />
      <Form.Item name="botProfileDisplayName" label="Reusable profile display name"><Input /></Form.Item>
      <SharedProfileSettingsFields />
      <Button type="primary" htmlType="submit">Save profile config</Button>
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
      title: profile.bot.running ? 'Stop and detach session' : 'Detach session',
      content: profile.bot.running
        ? `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This runtime binding is running, so the console will stop it before deleting the binding.`
        : `Detach ${sessionName} from ${props.detail.profile.botProfileDisplayName ?? props.detail.profile.botProfileId}? This deletes only the runtime binding.`,
      okText: profile.bot.running ? 'Stop and detach' : 'Detach session',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/${encodeURIComponent(profile.envFile)}`, {
            method: 'DELETE',
            bodyJson: { stopRunningRuntime: profile.bot.running }
          });
          message.success('Session detached from profile.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card title="Attached Sessions">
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
        {!props.detail.attachedProfiles.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No sessions use this profile" /> : null}
      </Card>
      <Card title="Available Sessions">
        <ResourceList
          rows={props.detail.availableSessions}
          preferredColumns={['whatsAppSessionDisplayName', 'whatsAppSessionId', 'whatsAppSessionWid', 'whatsAppSessionState', 'whatsAppSessionLastReadyAt']}
          actions={(row) => (
            <Button size="small" type="primary" onClick={() => props.onAttach(row as WhatsAppSessionSummary)}>Attach</Button>
          )}
        />
        {!props.detail.availableSessions.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No unattached sessions" /> : null}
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
    const bindingText = `${props.profile.bindingCount} runtime binding${props.profile.bindingCount === 1 ? '' : 's'}`;
    modal.confirm({
      title: 'Delete reusable bot profile',
      content: `Unbind and delete ${props.profile.botProfileDisplayName ?? props.profile.botProfileId}? This deletes the reusable profile and ${bindingText}. Stop any running bindings first.`,
      okText: 'Unbind and delete profile',
      okType: 'danger',
      async onOk() {
        try {
          await api(`/api/v1/profiles/templates/${encodeURIComponent(props.profile.botProfileId)}`, { method: 'DELETE' });
          message.success('Reusable bot profile deleted.');
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        }
      }
    });
  };
  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Deleting a reusable profile removes the profile and its runtime bindings." />
      <Button danger icon={<Trash2 size={15} />} onClick={deleteProfile}>Unbind and delete profile</Button>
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
        title="WhatsApp Session"
        emptyDescription="Select or link a WhatsApp session to manage linking and runtime bindings."
      />
    );
  }

  return (
    <>
      <EntityWorkspace
        title={account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}
        description={account.wid ?? 'Unbound'}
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
                    <Descriptions.Item label="Session">{account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}</Descriptions.Item>
                    <Descriptions.Item label="WhatsApp session ID">{account.whatsAppSessionId}</Descriptions.Item>
                    <Descriptions.Item label="WhatsApp WID">{account.wid ?? 'Unbound'}</Descriptions.Item>
                    <Descriptions.Item label="Runtime bindings">{account.profileCount}</Descriptions.Item>
                    <Descriptions.Item label="Running runtimes">{account.runningProfiles}</Descriptions.Item>
                    <Descriptions.Item label="Last ready">{account.lastReadyAt ?? 'Never'}</Descriptions.Item>
                  </Descriptions>
                  <SessionStatusPanel session={selectedProfile?.whatsappSession} />
                </Space>
              )
            },
            {
              key: 'linking',
              label: 'WhatsApp Linking',
              children: (
                <SessionLinkingPanel
                  account={account}
                  linkState={linkState}
                  onChanged={props.onChanged}
                />
              )
            },
            {
              key: 'profiles',
              label: 'Profiles',
              children: (
                <Space direction="vertical" size="large" className="full-width">
                  <Button icon={<Plus size={15} />} onClick={() => setCreateProfileOpen(true)}>Attach profile</Button>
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
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile selected" />
            },
            {
              key: 'settings',
              label: 'Runtime Settings',
              children: selectedProfile
                ? (
                    <Space direction="vertical" size="large" className="full-width">
                      <SessionRuntimeControls profile={selectedProfile} onChanged={props.onChanged} />
                      <ProfileSettingsForm profile={selectedProfile} onChanged={props.onChanged} />
                    </Space>
                  )
                : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No profile selected" />
            },
            {
              key: 'logs',
              label: 'Logs',
              children: <pre className="log-block">{selectedProfile?.logs || 'No profile logs.'}</pre>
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
  linkState: AsyncState<WhatsAppSessionLinkState>;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const [phoneNumber, setPhoneNumber] = useState('');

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

  const startLinking = async () => {
    try {
      await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/link`, { method: 'POST' });
      message.success('WhatsApp linking started.');
      refresh();
    } catch (error) {
      message.error(errorMessage(error));
    }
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

  const requestPairingCode = async () => {
    try {
      await api(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}/pairing-code`, {
        method: 'POST',
        bodyJson: { phoneNumber }
      });
      message.success('Pairing code requested.');
      props.linkState.reload();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  return (
    <AsyncBoundary state={props.linkState}>
      {(data) => {
        const linked = Boolean(data.session.wid);
        const stale = !linked && isStaleLinkSession(data.session);
        const canStart = !linked && !data.session?.active;
        const canCancel = !linked && data.session?.active;
        return (
          <Space direction="vertical" size="large" className="full-width">
            <Descriptions bordered size="small" column={1}>
              <Descriptions.Item label="Session">{data.session.displayName ?? data.session.whatsAppSessionId}</Descriptions.Item>
              <Descriptions.Item label="WhatsApp WID">{linked ? data.session.wid : 'Not linked'}</Descriptions.Item>
              <Descriptions.Item label="Link status"><StatusTag value={linkStatusLabel(data)} /></Descriptions.Item>
              <Descriptions.Item label="Last QR">{data.session?.lastQrAt ?? 'Unset'}</Descriptions.Item>
              <Descriptions.Item label="Pairing code expires">{data.session?.pairingCode?.expiresAt ?? 'Unset'}</Descriptions.Item>
            </Descriptions>
            {stale ? (
              <Alert
                type="warning"
                showIcon
                message="This link session is not running."
                description={data.session?.lastError ?? 'Start linking again to request a fresh WhatsApp QR code.'}
              />
            ) : null}
            <Space wrap>
              {canStart ? (
                <Button type="primary" icon={<RefreshCw size={15} />} onClick={() => void startLinking()}>{data.session ? 'Restart linking' : 'Start linking'}</Button>
              ) : null}
              {canCancel ? (
                <Button onClick={() => void cancelLinking()}>Cancel linking</Button>
              ) : null}
              <Button icon={<RefreshCw size={15} />} onClick={refresh}>Refresh</Button>
            </Space>
            {linked ? (
              <Alert type="success" showIcon message="This WhatsApp session is linked." description="Linking QR state is ignored while this session has a WhatsApp WID." />
            ) : null}
            {!linked ? (
              <Card title="QR Code" size="small">
                {data.session?.qrCode?.matrix?.length && !stale
                  ? <QrMatrixCanvas matrix={data.session.qrCode.matrix} />
                  : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={data.session?.active ? 'Waiting for WhatsApp QR update' : 'No active linking session'} />}
              </Card>
            ) : null}
            {!linked ? (
              <Card title="Manual Pairing Code" size="small">
                <Space direction="vertical" className="full-width">
                  <Space.Compact className="full-width">
                    <Input
                      value={phoneNumber}
                      onChange={(event) => setPhoneNumber(event.target.value)}
                      placeholder="Phone number with country code"
                      disabled={!data.session?.active}
                    />
                    <Button onClick={() => void requestPairingCode()} disabled={!data.session?.active || !phoneNumber.trim()}>Request code</Button>
                  </Space.Compact>
                  <Descriptions bordered size="small" column={1}>
                    <Descriptions.Item label="Pairing code">{data.session?.pairingCode?.code ?? 'Unset'}</Descriptions.Item>
                    <Descriptions.Item label="Received">{data.session?.pairingCode?.receivedAt ?? 'Unset'}</Descriptions.Item>
                  </Descriptions>
                </Space>
              </Card>
            ) : null}
            {data.session?.lastError && !stale && !linked ? <Alert type="error" showIcon message={data.session.lastError} /> : null}
            <Card title="Linker Logs" size="small">
              <pre className="log-block">{data.session?.logs || 'No linker logs.'}</pre>
            </Card>
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

function LinkNewWhatsAppSessionDrawer(props: {
  open: boolean;
  profiles: BotProfileState[];
  profileTemplates: BotProfileTemplateSummary[];
  onClose: () => void;
  onCreated: (sessionId: string) => void;
}): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const selectedProfileId = Form.useWatch('botProfileId', form);
  const nextPort = nextAvailablePort(props.profiles);
  const hasProfiles = props.profileTemplates.length > 0;

  return (
    <Drawer title="Link New WhatsApp Session" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        initialValues={{
          displayName: '',
          botProfileId: undefined,
          appPort: nextPort,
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
          let linked: WhatsAppSessionLinkState | null = null;
          try {
            linked = await api<WhatsAppSessionLinkState>('/api/v1/whatsapp-sessions/link', {
              method: 'POST',
              bodyJson: { displayName: values.displayName }
            });

            if (values.botProfileId) {
              await api('/api/v1/profiles', {
                method: 'POST',
                bodyJson: {
                  whatsAppSessionId: linked.session.whatsAppSessionId,
                  botProfileId: values.botProfileId,
                  runtimeBindingId: values.runtimeBindingId || undefined,
                  runtimeBindingDisplayName: values.runtimeBindingDisplayName || values.displayName,
                  appPort: values.appPort,
                  settings: {
                    ...values.settings,
                    waLinkMethod: 'qr',
                    waPairingPhoneNumber: '',
                    waPairingCodeIntervalMs: 180000,
                    waPairingCodeShowNotification: true
                  }
                }
              });
            }

            message.success(values.botProfileId ? 'WhatsApp linking started and profile attached.' : 'WhatsApp linking started.');
            props.onCreated(linked.session.whatsAppSessionId);
          } catch (error) {
            if (linked) {
              message.error(`WhatsApp linking started, but profile attachment failed: ${errorMessage(error)}`);
              props.onCreated(linked.session.whatsAppSessionId);
              return;
            }
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="displayName" label="WhatsApp session name" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botProfileId" label="Reusable bot profile">
          <Select
            allowClear
            showSearch
            disabled={!hasProfiles}
            placeholder={hasProfiles ? 'Attach an existing reusable profile later or select one now' : 'No reusable profiles yet'}
            options={props.profileTemplates.map((profile) => ({
              value: profile.botProfileId,
              label: `${profile.botProfileDisplayName ?? profile.botProfileId} (${profile.bindingCount} binding${profile.bindingCount === 1 ? '' : 's'})`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        {selectedProfileId ? (
          <>
            <Form.Item name="runtimeBindingId" label="Binding ID"><Input /></Form.Item>
            <Form.Item name="runtimeBindingDisplayName" label="Binding display name"><Input /></Form.Item>
            <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
            <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
            <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
          </>
        ) : null}
        <Button type="primary" htmlType="submit">Start linking</Button>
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
    <Drawer title="Create Reusable Bot Profile" open={props.open} onClose={props.onClose} width={720} destroyOnClose>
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
            message.success('Reusable profile created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Form.Item name="botProfileId" label="Reusable profile ID" rules={[{ required: true }]}><Input /></Form.Item>
        <Form.Item name="botProfileDisplayName" label="Reusable profile display name"><Input /></Form.Item>
        <SharedProfileSettingsFields />
        <Form.Item name="sessionIds" label="Attach existing sessions">
          <Select
            mode="multiple"
            allowClear
            showSearch
            placeholder="Optionally attach sessions now"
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
        <Button type="primary" htmlType="submit">Create profile</Button>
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
      title="Attach Session"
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
              message.success('Session attached to profile.');
              props.onCreated();
            } catch (error) {
              message.error(errorMessage(error));
            }
          }}
        >
          <Descriptions bordered size="small" column={1}>
            <Descriptions.Item label="Reusable profile">{profile.profile.botProfileDisplayName ?? profile.profile.botProfileId}</Descriptions.Item>
            <Descriptions.Item label="Session">{account.whatsAppSessionDisplayName ?? account.whatsAppSessionId}</Descriptions.Item>
            <Descriptions.Item label="WhatsApp WID">{account.whatsAppSessionWid ?? 'Unlinked'}</Descriptions.Item>
          </Descriptions>
          <Form.Item name="runtimeBindingId" label="Binding ID"><Input /></Form.Item>
          <Form.Item name="runtimeBindingDisplayName" label="Binding display name"><Input /></Form.Item>
          <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
          <SharedProfileSettingsFields />
          <Button type="primary" htmlType="submit">Attach session</Button>
        </Form>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No session selected" />}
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
    <Drawer title="Attach Profile" open={props.open} onClose={props.onClose} width={640} destroyOnClose>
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
            message.success('Profile attached.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}
      >
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="WhatsApp session">{props.account.whatsAppSessionDisplayName ?? props.account.whatsAppSessionId}</Descriptions.Item>
        </Descriptions>
        {!hasProfiles ? (
          <Alert
            type="info"
            showIcon
            message="Create a reusable bot profile before attaching one to this session."
          />
        ) : null}
        <Form.Item name="botProfileId" label="Reusable bot profile" rules={[{ required: true }]}>
          <Select
            showSearch
            disabled={!hasProfiles}
            placeholder="Select a reusable profile"
            options={props.profileTemplates.map((profile) => ({
              value: profile.botProfileId,
              label: `${profile.botProfileDisplayName ?? profile.botProfileId} (${profile.bindingCount} binding${profile.bindingCount === 1 ? '' : 's'})`
            }))}
            optionFilterProp="label"
          />
        </Form.Item>
        <Form.Item name="runtimeBindingId" label="Binding ID"><Input /></Form.Item>
        <Form.Item name="runtimeBindingDisplayName" label="Binding display name"><Input /></Form.Item>
        <Form.Item name="appPort" label="App port" rules={[{ required: true }]}><InputNumber min={1} max={65535} className="full-width" /></Form.Item>
        <Form.Item name={['settings', 'enableWhatsappRuntime']} label="Enable WhatsApp runtime" valuePropName="checked"><Switch /></Form.Item>
        <Form.Item name={['settings', 'startOnOperatorConsoleBoot']} label="Start on console boot" valuePropName="checked"><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" disabled={!hasProfiles}>Attach profile</Button>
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
      <Form.Item name="whatsAppSessionDisplayName" label="Session display name"><Input /></Form.Item>
      <Form.Item name="runtimeBindingDisplayName" label="Binding display name"><Input /></Form.Item>
      <Form.Item name="botProfileDisplayName" label="Reusable profile display name"><Input /></Form.Item>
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
          props.onChanged();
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

function SessionRuntimeControls(props: { profile: BotProfileState; onChanged: () => void }): ReactElement {
  const { message } = App.useApp();
  const requestRuntimeAction = async (action: 'start' | 'stop' | 'restart') => {
    try {
      await api(`/api/v1/profiles/${encodeURIComponent(props.profile.envFile)}/${action}`, { method: 'POST' });
      message.success(action === 'start' ? 'Runtime container start requested.' : action === 'stop' ? 'Runtime container stop requested.' : 'Runtime container restart requested.');
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  return (
    <Card title="Runtime Container" size="small">
      <Space direction="vertical" size="middle" className="full-width">
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Runtime binding">{props.profile.runtimeBindingDisplayName ?? props.profile.runtimeBindingId}</Descriptions.Item>
          <Descriptions.Item label="Reusable profile">{props.profile.botProfileDisplayName ?? props.profile.botProfileId}</Descriptions.Item>
          <Descriptions.Item label="Env file">{props.profile.envFile}</Descriptions.Item>
          <Descriptions.Item label="Status"><StatusTag value={props.profile.bot.running ? 'running' : 'stopped'} /></Descriptions.Item>
        </Descriptions>
        <Space wrap>
          <Button type="primary" icon={<Play size={15} />} disabled={props.profile.bot.running} onClick={() => void requestRuntimeAction('start')}>
            Start runtime container
          </Button>
          <Button icon={<Square size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('stop')}>
            Stop
          </Button>
          <Button icon={<RotateCw size={15} />} disabled={!props.profile.bot.running} onClick={() => void requestRuntimeAction('restart')}>
            Restart
          </Button>
        </Space>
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
    const bindingText = `${props.account.profileCount} runtime binding${props.account.profileCount === 1 ? '' : 's'}`;
    const linkEffect = linked
      ? 'WhatsApp will be unlinked before the session is deleted.'
      : activeLinking
        ? 'The active session linker will be stopped first; because no WhatsApp WID is bound, deletion then happens immediately.'
        : 'No WhatsApp WID is bound, so deletion happens immediately.';
    modal.confirm({
      title: 'Forget WhatsApp session',
      content: runtimeRunning
        ? `Forget ${sessionName}? This deletes the WhatsApp session and ${bindingText}. It has ${props.account.runningProfiles} running runtime binding${props.account.runningProfiles === 1 ? '' : 's'}; the console will stop them first. ${linkEffect}`
        : `Forget ${sessionName}? This deletes the WhatsApp session and ${bindingText}. ${linkEffect}`,
      okText: 'Forget session',
      okType: 'danger',
      async onOk() {
        const result = await api<{ deleted?: boolean; deletePending?: boolean }>(`/api/v1/whatsapp-sessions/${encodeURIComponent(props.account.whatsAppSessionId)}`, {
          method: 'DELETE',
          bodyJson: { confirm: true, stopRunningRuntime: runtimeRunning }
        });
        message.success(linked ? 'Session unlink and forget requested.' : 'Session forgotten.');
        props.onChanged();
        if (result.deleted || !linked) {
          props.onClose();
          return;
        }
        if (result.deletePending) {
          window.setTimeout(props.onChanged, 1500);
          window.setTimeout(props.onChanged, 5000);
        }
      }
    });
  };

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Alert type="warning" showIcon message="Dangerous session and profile operations" />
      {linked ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this session will unlink WhatsApp first, then delete the WhatsApp session and its runtime bindings."
        />
      ) : null}
      {!linked && activeLinking ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this session will stop the active linker, then delete the session because no WhatsApp WID is bound."
        />
      ) : null}
      {runtimeRunning ? (
        <Alert
          type="warning"
          showIcon
          message="Forgetting this session will stop running runtime bindings first."
        />
      ) : null}
      <Space wrap>
        <Button danger icon={<Trash2 size={15} />} onClick={forgetSession}>
          {runtimeRunning ? 'Stop runtime and forget session' : 'Forget session'}
        </Button>
        {selectedProfile ? (
          <Button danger icon={<Trash2 size={15} />} onClick={async () => {
          try {
            await api(`/api/v1/profiles/${encodeURIComponent(selectedProfile.envFile)}`, { method: 'DELETE' });
            message.success('Profile binding deleted.');
            props.onChanged();
            props.onClose();
          } catch (error) {
            message.error(errorMessage(error));
          }
        }}>Delete selected profile binding</Button>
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
        <Descriptions.Item label="Auth strategy">{session.authStrategy}</Descriptions.Item>
        <Descriptions.Item label="Auth client ID">{session.clientId}</Descriptions.Item>
        <Descriptions.Item label="Storage scope"><StatusTag value={session.storageScope} /></Descriptions.Item>
        <Descriptions.Item label="LocalAuth path">{session.localAuthPath ?? 'RemoteAuth'}</Descriptions.Item>
        <Descriptions.Item label="Recommended path">{session.recommendedLocalAuthPath ?? 'RemoteAuth'}</Descriptions.Item>
      </Descriptions>
      {session.message ? <Typography.Text type="secondary">{session.message}</Typography.Text> : null}
    </Space>
  );
}

function QrMatrixCanvas(props: { matrix: string[] }): ReactElement | null {
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !props.matrix.length) return;
    const moduleCount = props.matrix.length;
    const cellSize = Math.max(3, Math.floor(220 / moduleCount));
    canvas.width = moduleCount * cellSize;
    canvas.height = moduleCount * cellSize;
    const context = canvas.getContext('2d');
    if (!context) return;
    context.fillStyle = '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.fillStyle = '#000000';
    props.matrix.forEach((row, y) => {
      [...row].forEach((cell, x) => {
        if (cell !== ' ' && cell !== '0') {
          context.fillRect(x * cellSize, y * cellSize, cellSize, cellSize);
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
    groups.set(session.whatsAppSessionId, {
      id: session.whatsAppSessionId,
      whatsAppSessionId: session.whatsAppSessionId,
      whatsAppSessionDisplayName: session.whatsAppSessionDisplayName,
      wid: session.whatsAppSessionWid,
      state: session.whatsAppSessionState,
      lastReadyAt: session.whatsAppSessionLastReadyAt,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      profiles: []
    });
  }
  for (const profile of profiles) {
    const id = profile.whatsAppSessionId || profile.envFile;
    const group = groups.get(id) ?? {
      id,
      whatsAppSessionId: id,
      whatsAppSessionDisplayName: profile.whatsAppSessionDisplayName,
      wid: profile.whatsAppSessionWid,
      state: profile.whatsAppSessionState,
      lastReadyAt: profile.whatsAppSessionLastReadyAt,
      profileCount: 0,
      runningProfiles: 0,
      enabledProfiles: 0,
      profiles: []
    };
    group.whatsAppSessionDisplayName = group.whatsAppSessionDisplayName ?? profile.whatsAppSessionDisplayName;
    group.wid = group.wid ?? profile.whatsAppSessionWid;
    group.state = group.state ?? profile.whatsAppSessionState;
    group.lastReadyAt = latestTimestamp(group.lastReadyAt, profile.whatsAppSessionLastReadyAt);
    group.profileCount += 1;
    group.runningProfiles += profile.bot.running ? 1 : 0;
    group.enabledProfiles += profile.settings.enableWhatsappRuntime ? 1 : 0;
    group.profiles.push(profile);
    groups.set(id, group);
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
