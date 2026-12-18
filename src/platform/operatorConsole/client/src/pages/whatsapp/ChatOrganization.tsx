import { useFeedback, Alert, Button, Checkbox, Accordion, Input, Space, BodyText } from "#ui";
import { useState } from 'react';

import { errorMessage } from '../../api/client';
import { favouriteAction, postChatAction, type ChatOperation } from './conversationActions';

interface ChatList {
  id: string;
  name: string;
  member: boolean;
}

export function ChatOrganization(props: { runtimeBindingId: string; chatId: string; onChanged?: (() => void) | undefined }) {
  const { dialogs } = useFeedback();
  const [favorite, setFavorite] = useState<boolean>();
  const [lists, setLists] = useState<ChatList[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function operate<T>(operation: ChatOperation, confirm = false) {
    try {
      return await postChatAction<T>({ runtimeBindingId: props.runtimeBindingId, chatId: props.chatId }, operation, confirm);
    } finally {
      props.onChanged?.();
    }
  }

  async function loadLists() {
    setLists((await operate<{ items: ChatList[] }>({ kind: 'chat-lists' })).items);
  }

  async function loadFavorite() {
    setFavorite((await operate<{ favorite: boolean }>({ kind: 'chat-favorites' })).favorite);
  }

  async function run(work: () => Promise<void>) {
    setBusy(true);
    setError('');
    try { await work(); }
    catch (error) { setError(errorMessage(error)); }
    finally { setBusy(false); }
  }

  function edit(list?: ChatList) {
    let name = list?.name ?? '';
    dialogs.confirm({
      title: list ? 'Rename chat list' : 'Create chat list',
      confirm: { label: 'Save', onPress: async () => {
        if (!name.trim()) throw new Error('Enter a list name.');
        await operate({ kind: list ? 'rename-chat-list' : 'create-chat-list', name, ...(list ? { listId: list.id } : {}) });
        await loadLists();
      } },
      content: <Input aria-label="List name" defaultValue={name} onChange={event => { name = event.target.value; }} />,
    });
  }

  const favourite = favorite === undefined ? undefined : favouriteAction(favorite);
  return <Space direction="vertical" className="full-width">
    <Space wrap>
      <Button busy={busy} onClick={() => void run(loadFavorite)}>{favorite === undefined ? 'Load favorite status' : 'Refresh favorite status'}</Button>
      {favourite ? <Button busy={busy} onClick={() => void run(async () => {
            setFavorite((await operate<{ favorite: boolean }>(favourite.operation)).favorite);
          })}>{favourite.label}</Button> : null}
      <Button busy={busy} onClick={() => void run(loadLists)}>{lists ? 'Refresh lists' : 'Load chat lists'}</Button>
      <Button disabled={busy} onClick={() => edit()}>New list</Button>
    </Space>
    {error ? <Alert tone="info" withIcon title={error} /> : null}
    {lists?.length === 0 ? <BodyText type="secondary">No personal chat lists</BodyText> : null}
    {lists?.map(list => <div key={list.id} className="m-row">
      <Checkbox checked={list.member} disabled={busy} onChange={event => {
        const enabled = event.target.checked;
        void run(async () => {
          await operate({ kind: 'set-chat-list-member', listId: list.id, enabled });
          await loadLists();
        });
      }}>{list.name}</Checkbox>
      <Space wrap>
        <Button size="small" disabled={busy} onClick={() => edit(list)}>Rename</Button>
        <Button size="small" destructive disabled={busy} onClick={() => dialogs.confirm({
          title: 'Delete ' + list.name + '?', content: 'This removes the list from WhatsApp.',
          confirm: { destructive: true, onPress: async () => { await operate({ kind: 'delete-chat-list', listId: list.id }, true); await loadLists(); } },
        })}>Delete list</Button>
      </Space>
    </div>)}
  </Space>;
}

export function ChatOrganizationSection(props: { runtimeBindingId: string; chatId: string; onChanged?: (() => void) | undefined }) {
  return <Accordion sections={[{ key: 'lists', label: 'Favorites and custom lists', children: <ChatOrganization {...props} /> }]} />;
}
