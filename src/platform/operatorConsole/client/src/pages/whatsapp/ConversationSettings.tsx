import { useEffect, useState } from 'react';
import { Alert, App, Button, Select, Space, Typography } from 'antd';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { ChatOrganizationSection } from './ChatOrganization';
import { StringListInput } from '../../components/SchemaForm';
import { conversationCapabilities } from './conversationCapabilities';
import { Section, SettingRow } from '../../components/modern';

interface ConversationDetails {
  muted?: boolean;
  mutedUntil?: number;
  archived?: boolean;
  pinned?: boolean;
  disappearingSeconds?: number;
  advancedChatPrivacy?: boolean;
}

const MUTE_OPTIONS = [
  { value: 'eight-hours', label: '8 hours' },
  { value: 'one-week', label: '1 week' },
  { value: 'always', label: 'Always' }
];
const TIMER_OPTIONS = [
  { value: 0, label: 'Off' },
  { value: 86400, label: '24 hours' },
  { value: 604800, label: '7 days' },
  { value: 7776000, label: '90 days' }
];

export function ConversationSettings(props: {
  runtimeBindingId: string;
  chatId: string;
  isDirect: boolean;
  isCommunity?: boolean | undefined;
}) {
  const { message, modal } = App.useApp();
  const [pinnedMessages, setPinnedMessages] = useState<{ id: string; body: string }[]>();
  const [detail, setDetail] = useState<ConversationDetails>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [duration, setDuration] = useState<number>();
  const [canLabel, setCanLabel] = useState(false);
  const { runtimeBindingId, chatId } = props;

  useEffect(() => {
    if (props.isCommunity) return;
    const controller = new AbortController();
    void api<ConversationDetails>('/api/v1/whatsapp/chat-actions', {
      method: 'POST', signal: controller.signal,
      bodyJson: { runtimeBindingId, chatId, operation: { kind: 'inspect-settings' } }
    }).then(value => {
      if (!controller.signal.aborted) { setDetail(value); setError(''); }
    }).catch(error => {
      if (!controller.signal.aborted) setError(errorMessage(error));
    });
    void conversationCapabilities(runtimeBindingId, chatId).then(caps => {
      if (!controller.signal.aborted) setCanLabel(caps.chatControls?.some(
        control => control.id === 'labels' && control.availability?.enabled === true
      ) ?? false);
    }).catch(() => undefined);
    return () => controller.abort();
  }, [runtimeBindingId, chatId, revision, props.isCommunity]);

  async function apply(operation: Record<string, unknown>, after?: () => void, confirm = false) {
    setBusy(true);
    setError('');
    try {
      const result = await api<{ completed?: boolean; status?: string }>('/api/v1/whatsapp/chat-actions', {
        method: 'POST',
        bodyJson: { runtimeBindingId, chatId, operation, confirm }
      });
      if (result.completed === false) throw new Error('WhatsApp declined the change.');
      after?.();
      setRevision(value => value + 1);
      void message.success(result.status === 'requested' ? 'Change requested. Refresh to check the native value.' : 'WhatsApp accepted the change.');
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const muteLabel = detail?.muted === true
    ? detail.mutedUntil ? 'Muted until ' + new Date(detail.mutedUntil).toLocaleString() : 'Muted'
    : detail?.muted === false ? 'Notifications on' : 'Mute status unknown';

  const nativeLink = (panel: string) => withQueryParams('/platform/whatsapp-web', { runtimeBindingId, chatId, nativePanel: panel });
  const panels = props.isCommunity ? [
    ['info', 'Community info'], ['report', 'Report to WhatsApp']
  ] : [
    ['call', 'Voice or video call'], ['search', 'Search this chat'], ['media', 'Media, links and documents'],
    ['starred', 'Starred messages'], ['security', 'Encryption'],
    ['lock', 'Chat lock'], ['report', 'Report to WhatsApp']
  ];

  return <Section title={props.isCommunity ? 'WhatsApp Web' : 'Notifications and chat settings'}>
    <Space wrap>{panels.map(([panel, label]) => <Button key={panel} href={nativeLink(panel!)}>{label}</Button>)}</Space>
    {error ? <Alert type="error" showIcon message={error} action={<Button onClick={() => setRevision(value => value + 1)}>Retry</Button>} /> : null}
    {!props.isCommunity ? <div className="m-setting-rows">
      <SettingRow label="Mute notifications" help={muteLabel}>
        <Select aria-label="Mute notifications for" placeholder="Mute for…" loading={busy} disabled={busy}
          options={MUTE_OPTIONS} onChange={(choice: string) => {
            const hours = choice === 'eight-hours' ? 8 : choice === 'one-week' ? 168 : 0;
            void apply({ kind: 'mute', ...(hours ? { until: Date.now() + hours * 3600000 } : {}) });
          }} value={null} />
        {detail?.muted !== false ? <Button disabled={busy} onClick={() => void apply({ kind: 'unmute' })}>Unmute</Button> : null}
      </SettingRow>
      {props.isDirect ? <SettingRow label="Disappearing messages"
        help={detail?.disappearingSeconds !== undefined ? 'Read from WhatsApp' : duration === undefined ? 'Current timer unknown' : 'Last change requested from WABP'}>
        <Select aria-label="Disappearing messages" placeholder="Choose a timer" value={detail?.disappearingSeconds ?? duration ?? null} options={TIMER_OPTIONS}
          disabled={busy} onChange={(value: number) => void apply({ kind: 'disappearing', durationSeconds: value }, () => setDuration(value))} />
      </SettingRow> : null}
      {props.isDirect ? <SettingRow label="Advanced Chat Privacy"
        help={detail?.advancedChatPrivacy === true ? 'On' : detail?.advancedChatPrivacy === false ? 'Off' : 'Current setting unknown'}>
        {detail?.advancedChatPrivacy !== undefined ? <Button disabled={busy} onClick={() => void apply({
          kind: 'direct-privacy', enabled: !detail.advancedChatPrivacy
        })}>{detail.advancedChatPrivacy ? 'Turn off' : 'Turn on'}</Button> : null}
        <Button href={nativeLink('privacy')}>Open in WhatsApp</Button>
      </SettingRow> : null}
      <SettingRow label="Organize chat">
        <Space wrap>
          <Button disabled={busy} onClick={() => void apply({ kind: detail?.archived ? 'unarchive' : 'archive' })}>
            {detail?.archived ? 'Unarchive' : 'Archive'}
          </Button>
          <Button disabled={busy} onClick={() => void apply({ kind: detail?.pinned ? 'unpin' : 'pin' })}>
            {detail?.pinned ? 'Unpin chat' : 'Pin chat'}
          </Button>
          <Button disabled={busy} onClick={() => void apply({ kind: 'read' })}>Mark read</Button>
          <Button disabled={busy} onClick={() => void apply({ kind: 'unread' })}>Mark unread</Button>
          {detail?.archived === undefined || detail?.pinned === undefined
            ? <Typography.Text type="secondary">Some chat settings are unknown</Typography.Text> : null}
        </Space>
      </SettingRow>
    </div> : null}
    {!props.isCommunity ? <Space direction="vertical" className="full-width">
      <Button disabled={busy} onClick={() => {
        setBusy(true);
        setError('');
        void api<{ id: string; body: string }[]>('/api/v1/whatsapp/chat-actions', {
          method: 'POST', bodyJson: { runtimeBindingId, chatId, operation: { kind: 'pinned-messages' } }
        }).then(setPinnedMessages).catch(error => setError(errorMessage(error))).finally(() => setBusy(false));
      }}>View pinned messages</Button>
      {pinnedMessages?.length === 0 ? <Typography.Text type="secondary">No pinned messages</Typography.Text> : null}
      {pinnedMessages?.map(item => <div key={item.id} className="m-row">{item.body || 'Pinned media'}</div>)}
    </Space> : null}
    {!props.isCommunity ? <ChatOrganizationSection runtimeBindingId={runtimeBindingId} chatId={chatId} /> : null}
    {canLabel ? <Button disabled={busy} onClick={() => {
      let labelIds: string[] = [];
      modal.confirm({ title: 'WhatsApp Business labels', content: <StringListInput placeholder="Label IDs" onChange={values => { labelIds = values; }} />,
        okText: 'Save labels', onOk: () => apply({ kind: 'labels', labelIds }) });
    }}>Business labels</Button> : null}
    {!props.isCommunity ? <Space wrap>
      {(['clear', 'delete'] as const).map(kind => <Button danger key={kind} disabled={busy} onClick={() => modal.confirm({
        title: kind === 'clear' ? 'Clear WhatsApp messages?' : 'Delete WhatsApp chat?',
        content: 'This changes the chat on this WhatsApp account. Retained archive data is managed in Archive management.',
        okButtonProps: { danger: true },
        onOk: () => apply({ kind }, undefined, true)
      })}>{kind === 'clear' ? 'Clear chat' : 'Delete chat'}</Button>)}
    </Space> : null}
  </Section>;
}
