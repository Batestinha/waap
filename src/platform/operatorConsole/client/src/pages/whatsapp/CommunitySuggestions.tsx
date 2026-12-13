import { useState } from 'react';
import { Alert, App, Button, Checkbox, Input, Select, Space, Typography } from '@m3/ui';
import { api, errorMessage } from '../../api/client';

interface Suggestion {
  childGroupJid: string;
  creatorJid: string;
}

export function CommunitySuggestions(props: {
  runtimeBindingId: string;
  communityId: string;
  hintChoices: { value: string; label: string }[];
  canReview: boolean;
  onChanged: () => void;
}) {
  const { modal, message } = App.useApp();
  const [hint, setHint] = useState(props.hintChoices[0]?.value);
  const [suggestions, setSuggestions] = useState<Suggestion[]>();
  const [busy, setBusy] = useState(false);
  const [failure, setFailure] = useState('');

  async function run<T>(operation: Record<string, unknown>, confirmed = false) {
    if (!hint) throw new Error('Choose a group you already joined.');
    return api<T>('/api/v1/whatsapp/chat-actions', {
      method: 'POST',
      bodyJson: {
        runtimeBindingId: props.runtimeBindingId, chatId: props.communityId,
        operation: { ...operation, hintGroupId: hint }, confirm: confirmed
      }
    });
  }

  async function load() {
    setBusy(true);
    setFailure('');
    try {
      setSuggestions(await run<Suggestion[]>({ kind: 'subgroup-suggestions' }));
    } catch (error) {
      setFailure(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  function decide(value: Suggestion, approve: boolean) {
    modal.confirm({
      title: approve ? 'Approve this group suggestion?' : 'Reject this group suggestion?',
      okButtonProps: { danger: !approve },
      onOk: async () => {
        const result = await run<{ linked?: boolean }>({
          kind: approve ? 'approve-subgroup-suggestion' : 'reject-subgroup-suggestion',
          groupId: value.childGroupJid, creatorId: value.creatorJid
        }, true);
        if (approve && result.linked !== true) void message.info('WhatsApp accepted the suggestion. The group link is awaiting confirmation.');
        props.onChanged();
        await load();
      }
    });
  }

  function propose(existing: boolean) {
    let candidate = '';
    let hidden = false;
    modal.confirm({
      title: existing ? 'Suggest an existing group' : 'Suggest a new group',
      content: <Space direction="vertical" className="full-width">
        <Input aria-label={existing ? 'Group WhatsApp ID' : 'Group name'} placeholder={existing ? 'Group WhatsApp ID' : 'Group name'}
          onChange={event => { candidate = event.target.value; }} />
        <Checkbox onChange={event => { hidden = event.target.checked; }}>Visible to group members only</Checkbox>
      </Space>,
      onOk: async () => {
        if (!candidate.trim()) throw new Error('Enter a group.');
        await run(existing
          ? { kind: 'suggest-existing-subgroup', groupId: candidate.trim(), hidden }
          : { kind: 'suggest-new-subgroup', title: candidate.trim(), hidden }, true);
        void message.success('Suggestion sent to community admins.');
      }
    });
  }

  return <Space direction="vertical" className="full-width">
    <Select aria-label="Joined community subgroup" placeholder="Choose a group you already joined"
      value={hint} options={props.hintChoices} onChange={value => { setHint(value); setSuggestions(undefined); }} showSearch optionFilterProp="label" />
    {failure ? <Alert type="error" showIcon message={failure} /> : null}
    <Space wrap>
      <Button disabled={!hint} onClick={() => propose(false)}>Suggest new group</Button>
      <Button disabled={!hint} onClick={() => propose(true)}>Suggest existing group</Button>
      {props.canReview ? <Button disabled={!hint} loading={busy} onClick={() => void load()}>Review suggestions</Button> : null}
    </Space>
    {suggestions?.length === 0 ? <Typography.Text type="secondary">No pending subgroup suggestions</Typography.Text> : null}
    {suggestions?.map(value => <div key={value.childGroupJid + value.creatorJid} className="m-row">
      <Typography.Text copyable>{value.childGroupJid}</Typography.Text>
      <Space wrap><Button onClick={() => decide(value, true)}>Approve</Button><Button danger onClick={() => decide(value, false)}>Reject</Button></Space>
    </div>)}
  </Space>;
}
