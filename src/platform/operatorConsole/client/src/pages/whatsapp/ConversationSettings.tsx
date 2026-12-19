import { useFeedback, Alert, Button, ComboBox, Space, BodyText } from "#ui";
import { useEffect, useState } from 'react';

import { api, errorMessage, withQueryParams } from '../../api/client';
import {
  chatActionSuccess, chatRemovalActions, confirmChatRemoval, isChatMuted, MUTE_OPTIONS, muteOperation, organizeChatActions, postChatAction,
  requireCompleted, TIMER_OPTIONS, type ChatOperation, type ConversationState
} from './conversationActions';
import { ChatOrganizationSection } from './ChatOrganization';
import { Section, SettingRow } from '../../components/modern';

interface ConversationDetails extends ConversationState {
  disappearingSeconds?: number;
  advancedChatPrivacy?: boolean;
}

export function ConversationSettings(props: {
  runtimeBindingId: string;
  chatId: string;
  isDirect: boolean;
  onOrganizationChanged?: (() => void) | undefined;
}) {
  const { toast, dialogs } = useFeedback();
  const [detail, setDetail] = useState<ConversationDetails>();
  const [revision, setRevision] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [duration, setDuration] = useState<number>();
  const { runtimeBindingId, chatId } = props;

  useEffect(() => {
    const controller = new AbortController();
    void api<ConversationDetails>('/api/v1/whatsapp/chat-actions', {
      method: 'POST', signal: controller.signal,
      bodyJson: { runtimeBindingId, chatId, operation: { kind: 'inspect-settings' } }
    }).then(value => {
      if (!controller.signal.aborted) { setDetail(value); setError(''); }
    }).catch(error => {
      if (!controller.signal.aborted) setError(errorMessage(error));
    });
    return () => controller.abort();
  }, [runtimeBindingId, chatId, revision]);

  async function apply(operation: ChatOperation, after?: () => void, confirm = false) {
    setBusy(true);
    setError('');
    try {
      const result = await postChatAction<{ completed?: boolean; status?: string }>({ runtimeBindingId, chatId }, operation, confirm);
      requireCompleted(result);
      after?.();
      setRevision(value => value + 1);
      void toast.success(chatActionSuccess(result));
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  const muted = isChatMuted(detail);
  const muteLabel = muted
    ? detail?.mutedUntil && detail.mutedUntil !== -1 ? 'Muted until ' + new Date(detail.mutedUntil).toLocaleString() : 'Muted'
    : detail?.muted === false || detail?.mutedUntil !== undefined ? 'Notifications on' : 'Mute status unknown';
  const { archive, pin, reading } = organizeChatActions(detail);

  const nativeLink = (panel: string) => withQueryParams('/native-ui', { runtimeBindingId, chatId, nativePanel: panel });
  const panels = [
    ['security', 'Encryption'], ['lock', 'Chat lock']
  ];

  return <Section title="Notifications and chat settings">
    <Space wrap>{panels.map(([panel, label]) => <Button key={panel} href={nativeLink(panel!)}>{label}</Button>)}</Space>
    {error ? <Alert tone="error" withIcon title={error} action={<Button onClick={() => setRevision(value => value + 1)}>Retry</Button>} /> : null}
    <div className="m-setting-rows">
      <SettingRow label="Mute notifications" help={muteLabel}>
        {muted ? <Button disabled={busy} onClick={() => void apply({ kind: 'unmute' })}>Unmute</Button>
          : <ComboBox aria-label="Mute notifications for" placeholder="Mute for…" loading={busy} disabled={busy}
            options={MUTE_OPTIONS} onChange={(choice: string) => void apply(muteOperation(choice))} value={null} />}
      </SettingRow>
      {props.isDirect ? <SettingRow label="Disappearing messages"
        help={detail?.disappearingSeconds !== undefined ? 'Read from WhatsApp' : duration === undefined ? 'Current timer unknown' : 'Last change requested from WAAP'}>
        <ComboBox aria-label="Disappearing messages" placeholder="Choose a timer" value={detail?.disappearingSeconds ?? duration ?? null} options={TIMER_OPTIONS}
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
          {[archive, pin, ...reading].map(({ kind, label }) => <Button key={kind} disabled={busy}
            onClick={() => void apply({ kind })}>{label}</Button>)}
          {detail?.archived === undefined || detail?.pinned === undefined
            ? <BodyText type="secondary">Some chat settings are unknown</BodyText> : null}
        </Space>
      </SettingRow>
    </div>
    <ChatOrganizationSection runtimeBindingId={runtimeBindingId} chatId={chatId} onChanged={props.onOrganizationChanged} />
    <Space wrap>
      {chatRemovalActions.map(action => <Button destructive key={action.kind} disabled={busy}
        onClick={() => confirmChatRemoval(dialogs, action, () => apply({ kind: action.kind }, undefined, true))}>{action.label}</Button>)}
    </Space>
  </Section>;
}
