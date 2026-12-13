import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, List, Space, Spin, Switch, Typography } from '@m3/ui';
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
    <Typography.Paragraph type="secondary">Choose which activity needs your attention. Changes apply across this console. Enabling a category does not replay old activity.</Typography.Paragraph>
    {error ? <Alert type="error" showIcon message={error} /> : null}
    {!data && !error ? <Spin /> : null}
    {data ? <List dataSource={data.categories} renderItem={(category) => <List.Item extra={
      <Switch aria-label={category.label} checked={category.enabled} disabled={Boolean(saving)} loading={saving === category.id} onChange={(checked) => void save(category.id, checked)} />
    }><List.Item.Meta title={category.label} description={category.description} /></List.Item>} /> : null}
  </Space>;
}
