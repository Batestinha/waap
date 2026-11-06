import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Alert, Badge, Button, Empty, Popover, Space, Tooltip, Typography } from 'antd';
import { Bell, Eye } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { routeForPage } from '../app/paths';
import { api, errorMessage } from '../api/client';
import { NOTIFICATIONS_CHANGED, notificationsChanged } from '../api/notificationEvents';
import type {
  OperatorConsoleNotification,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSummary,
  OperatorConsolePageDescriptor
} from '../types';



export function NotificationBell(props: { pages: OperatorConsolePageDescriptor[] }): ReactElement {
  const [summary, setSummary] = useState<OperatorConsoleNotificationSummary | null>(null);
  const [preview, setPreview] = useState<OperatorConsoleNotification[]>([]);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const navigate = useNavigate();
  const notificationsPage = props.pages.find((page) => page.id === 'operator-notifications');
  const notificationsPath = notificationsPage ? routeForPage(notificationsPage) : '/operator-console/notifications';

  const reloadSummary = useCallback(async () => {
    try {
      setSummary(await api<OperatorConsoleNotificationSummary>('/api/v1/operator-console/notifications/summary'));
      setError('');
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, []);

  const reloadPreview = useCallback(async () => {
    try {
      const response = await api<OperatorConsoleNotificationListResponse>('/api/v1/operator-console/notifications?status=active&actionableOnly=true&limit=5');
      setPreview(response.notifications);
      setSummary(response.summary);
    } catch (reason) {
      setError(errorMessage(reason));
    }
  }, []);

  useEffect(() => {
    void reloadSummary();
    const handle = window.setInterval(() => void reloadSummary(), notificationsPage?.refreshIntervalMs ?? 30000);
    return () => window.clearInterval(handle);
  }, [reloadSummary, notificationsPage?.refreshIntervalMs]);

  useEffect(() => {
    if (open) {
      void reloadPreview();
    }
  }, [open, reloadPreview]);

  const markAllRead = async () => {
    try {
    await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
    await reloadPreview();
    notificationsChanged();
    } catch (reason) { setError(errorMessage(reason)); }
  };

  useEffect(() => {
    const changed = () => { void reloadSummary(); if (open) void reloadPreview(); };
    window.addEventListener(NOTIFICATIONS_CHANGED, changed);
    return () => window.removeEventListener(NOTIFICATIONS_CHANGED, changed);
  }, [open, reloadSummary, reloadPreview]);

  const openCenter = () => {
    setOpen(false);
    navigate(notificationsPath);
  };

  return (
    <Popover
      trigger="click"
      open={open}
      onOpenChange={setOpen}
      placement="bottomRight"
      content={(
        <div className="notification-popover">
          <div className="notification-popover-header">
            <Typography.Text strong>Needs attention</Typography.Text>
            <Typography.Text type="secondary">{summary ? `${summary.unread} unread` : 'Unavailable'}</Typography.Text>
          </div>
          {error || summary?.collection?.stale ? <Alert type="warning" showIcon message="Notifications are temporarily delayed" /> : null}
          {preview.length ? (
            <div className="notification-popover-list">
              {preview.map((notification) => (
                <button
                  type="button"
                  className="notification-popover-item"
                  key={notification.id}
                  onClick={() => {
                    const action = notification.actions.find(action => action.kind === 'navigate');
                    setOpen(false);
                    navigate(action?.kind === 'navigate' ? action.path : notificationsPath);
                  }}
                >
                  <span className={`notification-dot notification-dot-${notification.severity}`} />
                  <span>
                    <Typography.Text strong>{notification.title}</Typography.Text>
                    <Typography.Text type="secondary">{notification.primaryLabel ?? notification.domain}</Typography.Text>
                  </span>
                </button>
              ))}
            </div>
          ) : (
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={error ? "Notifications unavailable" : "No active attention items"} />
          )}
          <Space wrap size="small" className="notification-popover-actions">
            <Button size="small" icon={<Eye size={15} />} disabled={!summary?.unread} onClick={() => void markAllRead()}>Mark all read</Button>
            <Button size="small" type="primary" onClick={openCenter}>Open attention</Button>
          </Space>
        </div>
      )}
    >
      <Tooltip title="Notifications">
        <Button type="text" aria-label="Notifications">
          <Badge count={summary?.actionable ?? summary?.active ?? 0} size="small" overflowCount={99}>
            <Bell size={18} />
          </Badge>
        </Button>
      </Tooltip>
    </Popover>
  );
}
