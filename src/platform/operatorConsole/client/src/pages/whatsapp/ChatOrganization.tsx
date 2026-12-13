import { useState } from 'react';
import { Alert, App, Button, Checkbox, Collapse, Input, Space, Typography } from '@m3/ui';
import { api, errorMessage } from '../../api/client';

interface ChatList {
  id: string;
  name: string;
  member: boolean;
}

export function ChatOrganization(props: { runtimeBindingId: string; chatId: string }) {
  const { modal } = App.useApp();
  const [favorite, setFavorite] = useState<boolean>();
  const [lists, setLists] = useState<ChatList[]>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  function operate<T>(operation: Record<string, unknown>, confirm = false) {
    return api<T>('/api/v1/whatsapp/chat-actions', {
      method: 'POST', bodyJson: { ...props, operation, confirm }
    });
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
    modal.confirm({
      title: list ? 'Rename chat list' : 'Create chat list',
      okText: 'Save',
      content: <Input aria-label="List name" defaultValue={name} onChange={event => { name = event.target.value; }} />,
      onOk: async () => {
        if (!name.trim()) throw new Error('Enter a list name.');
        await operate({ kind: list ? 'rename-chat-list' : 'create-chat-list', name, ...(list ? { listId: list.id } : {}) });
        await loadLists();
      }
    });
  }

  return <Space direction="vertical" className="full-width">
    <Space wrap>
      <Button loading={busy} onClick={() => void run(loadFavorite)}>{favorite === undefined ? 'Load favorite status' : 'Refresh favorite status'}</Button>
      {favorite !== undefined ? <Button loading={busy} onClick={() => void run(async () => {
            setFavorite((await operate<{ favorite: boolean }>({ kind: 'set-chat-favorite', enabled: !favorite })).favorite);
          })}>{favorite ? 'Remove from Favorites' : 'Add to Favorites'}</Button> : null}
      <Button loading={busy} onClick={() => void run(loadLists)}>{lists ? 'Refresh lists' : 'Load chat lists'}</Button>
      <Button disabled={busy} onClick={() => edit()}>New list</Button>
    </Space>
    {error ? <Alert type="info" showIcon message={error} /> : null}
    {lists?.length === 0 ? <Typography.Text type="secondary">No personal chat lists</Typography.Text> : null}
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
        <Button size="small" danger disabled={busy} onClick={() => modal.confirm({
          title: 'Delete ' + list.name + '?', content: 'This removes the list from WhatsApp.',
          okButtonProps: { danger: true },
          onOk: async () => { await operate({ kind: 'delete-chat-list', listId: list.id }, true); await loadLists(); }
        })}>Delete list</Button>
      </Space>
    </div>)}
  </Space>;
}

export function ChatOrganizationSection(props: { runtimeBindingId: string; chatId: string }) {
  return <Collapse items={[{ key: 'lists', label: 'Favorites and custom lists', children: <ChatOrganization {...props} /> }]} />;
}
