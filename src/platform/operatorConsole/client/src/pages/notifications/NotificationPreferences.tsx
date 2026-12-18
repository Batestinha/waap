import { ChatNotificationSettings } from './ChatNotificationSettings';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { AdwaitaPreferencesGroup, Alert, Space, LoadingIndicator, PreferenceField, Switch } from '#ui';
import { api, errorMessage } from '../../api/client';
import { notificationsChanged } from '../../api/notificationEvents';
import type { NotificationPreferencesResponse } from '../../types';

export function NotificationPreferences(props: { apiPath: string }): ReactElement {
  const [data, setData] = useState<NotificationPreferencesResponse | null>(null);
  const [error, setError] = useState('');
  const [saving, setSaving] = useState('');
  useEffect(() => {
    let cancelled = false;
    void api<NotificationPreferencesResponse>(props.apiPath).then((response) => { if (!cancelled) setData(response); })
      .catch((reason) => { if (!cancelled) setError(errorMessage(reason)); });
    return () => { cancelled = true; };
  }, [props.apiPath]);
  const save = async (id: string, enabled: boolean) => {
    setSaving(id); setError('');
    try {
      setData(await api<NotificationPreferencesResponse>(props.apiPath, { method: 'PATCH', bodyJson: { categories: { [id]: enabled } } }));
      notificationsChanged();
    } catch (reason) { setError(errorMessage(reason)); }
    finally { setSaving(''); }
  };
  return <Space direction="vertical" size="middle" className="full-width">
    <AdwaitaPreferencesGroup title="Attention" description="Choose which activity needs your attention. Changes apply across this console. Enabling a category does not replay old activity.">
      {error ? <Alert tone="error" withIcon title={error} /> : null}
      {!data && !error ? <LoadingIndicator /> : null}
      {data?.categories.map(category => <PreferenceField key={category.id} label={category.label} help={category.description} kind="switch">
        <Switch aria-label={category.label} checked={category.enabled} disabled={Boolean(saving)} busy={saving === category.id}
          onChange={checked => void save(category.id, checked)} />
      </PreferenceField>)}
    </AdwaitaPreferencesGroup>
    <ChatNotificationSettings />
  </Space>;
}
