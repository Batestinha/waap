import type { ReactElement } from 'react';
import { useCallback, useEffect, useState } from 'react';
import { Badge, Button, Empty, Popover, Space, Tooltip, Typography } from 'antd';
import { Bell, Eye } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import { routeForPage } from '../app/paths';
import { api } from '../api/client';
import type {
  OperatorConsoleNotification,
  OperatorConsoleNotificationListResponse,
  OperatorConsoleNotificationSummary,
  OperatorConsolePageDescriptor
} from '../types';

const SUMMARY_REFRESH_INTERVAL_MS = 10000;

export function NotificationBell(props: { pages: OperatorConsolePageDescriptor[] }): ReactElement {
  const [summary, setSummary] = useState<OperatorConsoleNotificationSummary | null>(null);
  const [preview, setPreview] = useState<OperatorConsoleNotification[]>([]);
  const [open, setOpen] = useState(false);
  const navigate = useNavigate();
  const notificationsPage = props.pages.find((page) => page.id === 'operator-notifications');
  const notificationsPath = notificationsPage ? routeForPage(notificationsPage) : '/operator-console/notifications';

  const reloadSummary = useCallback(async () => {
    try {
      setSummary(await api<OperatorConsoleNotificationSummary>('/api/v1/operator-console/notifications/summary'));
    } catch {
      setSummary(null);
    }
  }, []);

  const reloadPreview = useCallback(async () => {
    try {
      const response = await api<OperatorConsoleNotificationListResponse>('/api/v1/operator-console/notifications?status=unread&limit=5');
      setPreview(response.notifications);
      setSummary(response.summary);
    } catch {
      setPreview([]);
    }
  }, []);

  useEffect(() => {
    void reloadSummary();
    const handle = window.setInterval(() => void reloadSummary(), SUMMARY_REFRESH_INTERVAL_MS);
    return () => window.clearInterval(handle);
  }, [reloadSummary]);

  useEffect(() => {
    if (open) {
      void reloadPreview();
    }
  }, [open, reloadPreview]);

  const markAllRead = async () => {
    await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
    await reloadPreview();
    await reloadSummary();
  };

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
            <Typography.Text strong>Notifications</Typography.Text>
            <Typography.Text type="secondary">{summary ? `${summary.unread} unread` : 'Unavailable'}</Typography.Text>
          </div>
          {preview.length ? (
            <div className="notification-popover-list">
              {preview.map((notification) => (
                <button
                  type="button"
                  className="notification-popover-item"
                  key={notification.id}
                  onClick={openCenter}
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
            <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No unread notifications" />
          )}
          <Space wrap size="small" className="notification-popover-actions">
            <Button size="small" icon={<Eye size={15} />} disabled={!summary?.unread} onClick={() => void markAllRead()}>Mark all read</Button>
            <Button size="small" type="primary" onClick={openCenter}>Open center</Button>
          </Space>
        </div>
      )}
    >
      <Tooltip title="Notifications">
        <Button type="text" aria-label="Notifications">
          <Badge count={summary?.unread ?? 0} size="small" overflowCount={99}>
            <Bell size={18} />
          </Badge>
        </Button>
      </Tooltip>
    </Popover>
  );
}
