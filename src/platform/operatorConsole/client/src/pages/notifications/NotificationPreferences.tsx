import { ChatNotificationSettings } from './ChatNotificationSettings';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, RecordList, Space, LoadingIndicator, Switch, BodyParagraph, ListRowContent, ListRow } from '#ui';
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
    <BodyParagraph type="secondary">Choose which activity needs your attention. Changes apply across this console. Enabling a category does not replay old activity.</BodyParagraph>
    {error ? <Alert tone="error" withIcon title={error} /> : null}
    {!data && !error ? <LoadingIndicator /> : null}
    {data ? <RecordList records={data.categories} renderRow={(category) => <ListRow extra={
      <Switch aria-label={category.label} checked={category.enabled} disabled={Boolean(saving)} busy={saving === category.id} onChange={(checked) => void save(category.id, checked)} />
    }><ListRowContent title={category.label} description={category.description} /></ListRow>} /> : null}
    <ChatNotificationSettings />
  </Space>;
}
