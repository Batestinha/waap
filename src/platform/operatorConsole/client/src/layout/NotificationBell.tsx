import { ActionIcon } from '../components/ActionIcon';
import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, Badge, Button, DrawerPanel, Empty, Popover, Space, LoadingIndicator, BodyText } from '#ui';
import { Bell } from '../components/ActionSymbols';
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

export function NotificationBell(props: { pages: OperatorConsolePageDescriptor[]; isMobile: boolean; menuItem?: boolean }): ReactElement {
  const [summary, setSummary] = useState<OperatorConsoleNotificationSummary | null>(null);
  const [preview, setPreview] = useState<OperatorConsoleNotification[] | null>(null);
  const [open, setOpen] = useState(false);
  const [error, setError] = useState('');
  const [markingRead, setMarkingRead] = useState(false);
  const navigate = useNavigate();
  const notificationsPage = props.pages.find(page => page.id === 'operator-notifications');
  const centerPath = notificationsPage ? routeForPage(notificationsPage) : '/operator-console/notifications';
  const unreadPath = `${centerPath}?status=unread`;

  useEffect(() => {
    let request: AbortController | undefined;
    const reload = async () => {
      request?.abort();
      request = new AbortController();
      const { signal } = request;
      try {
        if (open) {
          const response = await api<OperatorConsoleNotificationListResponse>(
            '/api/v1/operator-console/notifications?status=unread&limit=5', { signal }
          );
          if (signal.aborted) return;
          setPreview(response.notifications);
          setSummary(response.summary);
        } else {
          const response = await api<OperatorConsoleNotificationSummary>('/api/v1/operator-console/notifications/summary', { signal });
          if (signal.aborted) return;
          setSummary(response);
        }
        setError('');
      } catch (reason) {
        if (!signal.aborted) setError(errorMessage(reason));
      }
    };
    void reload();
    const interval = window.setInterval(reload, notificationsPage?.refreshIntervalMs ?? 30000);
    window.addEventListener(NOTIFICATIONS_CHANGED, reload);
    return () => {
      request?.abort();
      window.clearInterval(interval);
      window.removeEventListener(NOTIFICATIONS_CHANGED, reload);
    };
  }, [open, notificationsPage?.refreshIntervalMs]);

  const changeOpen = (next: boolean) => {
    if (next && !open) {
      setPreview(null);
      setError('');
    }
    setOpen(next);
  };
  const goTo = (path: string) => {
    setOpen(false);
    navigate(path);
  };
  const markAllRead = async () => {
    setMarkingRead(true);
    try {
      await api('/api/v1/operator-console/notifications/read-all', { method: 'POST', bodyJson: {} });
      notificationsChanged();
    } catch (reason) {
      setError(errorMessage(reason));
    } finally {
      setMarkingRead(false);
    }
  };

  // Popover passes its trigger props and ref to its direct child.
  const unread = summary?.unread ?? 0;
  const bell = (
    <Button variant="text" aria-label="Notifications" title={props.menuItem ? undefined : 'Notifications'}
      aria-description={summary ? `${unread} unread` : undefined} aria-expanded={open} aria-haspopup="dialog"
      onClick={props.isMobile ? () => changeOpen(true) : undefined} icon={<Bell size={18} />}>
      {props.menuItem || unread > 0 ? <>{props.menuItem && 'Notifications'}<Badge count={unread} size="small" overflowCount={99} /></> : null}
    </Button>
  );
  const heading = (
    <div className="notification-popover-header">
      <BodyText strong>Notifications</BodyText>
      <BodyText type="secondary">{summary ? `${summary.unread} unread` : 'Unavailable'}</BodyText>
    </div>
  );
  const items = (
    <div className="notification-popover-list">
      {error || summary?.collection?.stale ? <Alert tone="warning" withIcon title="Notifications are temporarily delayed" /> : null}
      {preview === null
        ? (error ? <Empty compact description="Notifications unavailable" /> : <LoadingIndicator aria-label="Loading notifications" />)
        : preview.length === 0
          ? <Empty compact description="No unread notifications" />
          : preview.map(notification => (
            <button type="button" className="notification-popover-item" key={notification.id} onClick={() => {
              const action = notification.actions.find(action => action.kind === 'navigate');
              goTo(action?.kind === 'navigate' ? action.path : `${unreadPath}&notification=${encodeURIComponent(notification.id)}`);
            }}>
              <span className={`notification-dot notification-dot-${notification.severity}`} />
              <span>
                <BodyText strong>{notification.title}</BodyText>
                <BodyText type="secondary">{notification.primaryLabel ?? notification.domain}</BodyText>
              </span>
            </button>
          ))}
    </div>
  );
  const actions = (
    <Space wrap size="small" className="notification-popover-actions">
      <Button size="small" icon={<ActionIcon name="mark-all-read" />} disabled={!summary?.unread} busy={markingRead} onClick={() => void markAllRead()}>Mark all read</Button>
      <Button size="small" variant="primary" onClick={() => goTo(summary?.unread ? unreadPath : centerPath)}>Open attention</Button>
    </Space>
  );

  if (props.isMobile) {
    return <>
      {bell}
      <DrawerPanel side="bottom" height="auto" rootClassName="notification-drawer" title={heading} actions={actions}
        open={open} onDismiss={() => changeOpen(false)}>
        {items}
      </DrawerPanel>
    </>;
  }
  return (
    <Popover trigger="click" open={open} onOpenChange={changeOpen} placement="bottomRight"
      content={<div className="notification-popover">{heading}{items}{actions}</div>}>
      {bell}
    </Popover>
  );
}
