import { useState } from 'react';
import { App, Button } from 'antd';
import { RefreshCw } from 'lucide-react';
import { api, errorMessage, runOperatorAction } from '../../api/client';

export function SyncChatsAndContacts(props: { runtimeBindingId: string; compact?: boolean; onSynced: () => void }) {
  const { message } = App.useApp();
  const [syncing, setSyncing] = useState(false);
  async function sync() {
    setSyncing(true);
    try {
      const results = await Promise.allSettled([
        api('/api/v1/groups/discover', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId } }),
        runOperatorAction('account.refreshKnownAccounts', { runtimeBindingId: props.runtimeBindingId })
      ]);
      props.onSynced();
      const labels = ['Chats', 'Contacts'];
      results.forEach((result, index) => {
        if (result.status === 'rejected') void message.error(`${labels[index]} could not sync. ${errorMessage(result.reason)}`);
      });
      if (results.every(result => result.status === 'fulfilled')) void message.success('Chats and contacts synced.');
    } finally {
      setSyncing(false);
    }
  }
  return <Button type={props.compact ? 'text' : 'default'} aria-label="Sync chats and contacts"
    title={props.compact ? 'Sync chats and contacts' : undefined} icon={<RefreshCw size={17} />}
    loading={syncing} onClick={() => void sync()}>{props.compact ? null : 'Sync chats and contacts'}</Button>;
}
