import { useFeedback, Alert, Button, Checkbox, Input, ComboBox, Space, BodyText } from "#ui";
import { useState } from 'react';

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
  const { dialogs, toast } = useFeedback();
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
    dialogs.confirm({
      title: approve ? 'Approve this group suggestion?' : 'Reject this group suggestion?',
      confirm: { destructive: !approve, onPress: async () => {
        const result = await run<{ linked?: boolean }>({
          kind: approve ? 'approve-subgroup-suggestion' : 'reject-subgroup-suggestion',
          groupId: value.childGroupJid, creatorId: value.creatorJid
        }, true);
        if (approve && result.linked !== true) void toast.info('WhatsApp accepted the suggestion. The group link is awaiting confirmation.');
        props.onChanged();
        await load();
      } },
    });
  }

  function propose(existing: boolean) {
    let candidate = '';
    let hidden = false;
    dialogs.confirm({
      title: existing ? 'Suggest an existing group' : 'Suggest a new group',
      content: <Space direction="vertical" className="full-width">
        <Input aria-label={existing ? 'Group WhatsApp ID' : 'Group name'} placeholder={existing ? 'Group WhatsApp ID' : 'Group name'}
          onChange={event => { candidate = event.target.value; }} />
        <Checkbox onChange={event => { hidden = event.target.checked; }}>Visible to group members only</Checkbox>
      </Space>,
      confirm: { onPress: async () => {
        if (!candidate.trim()) throw new Error('Enter a group.');
        await run(existing
          ? { kind: 'suggest-existing-subgroup', groupId: candidate.trim(), hidden }
          : { kind: 'suggest-new-subgroup', title: candidate.trim(), hidden }, true);
        void toast.success('Suggestion sent to community admins.');
      } }
    });
  }

  return <Space direction="vertical" className="full-width">
    <ComboBox aria-label="Joined community subgroup" placeholder="Choose a group you already joined"
      value={hint} options={props.hintChoices} onChange={value => { setHint(value); setSuggestions(undefined); }} searchable searchField="label" />
    {failure ? <Alert tone="error" withIcon title={failure} /> : null}
    <Space wrap>
      <Button disabled={!hint} onClick={() => propose(false)}>Suggest new group</Button>
      <Button disabled={!hint} onClick={() => propose(true)}>Suggest existing group</Button>
      {props.canReview ? <Button disabled={!hint} busy={busy} onClick={() => void load()}>Review suggestions</Button> : null}
    </Space>
    {suggestions?.length === 0 ? <BodyText type="secondary">No pending subgroup suggestions</BodyText> : null}
    {suggestions?.map(value => <div key={value.childGroupJid + value.creatorJid} className="m-row">
      <BodyText copyable>{value.childGroupJid}</BodyText>
      <Space wrap><Button onClick={() => decide(value, true)}>Approve</Button><Button destructive onClick={() => decide(value, false)}>Reject</Button></Space>
    </div>)}
  </Space>;
}
