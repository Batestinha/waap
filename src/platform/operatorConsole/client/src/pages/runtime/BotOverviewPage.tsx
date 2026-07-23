import type { ReactElement } from 'react';
import { Alert, Button, Card, Descriptions, Space, Typography } from 'antd';
import { Archive, Languages, MessageSquare, Network, RefreshCw, Shield, UsersRound } from 'lucide-react';
import { useNavigate } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { routeForPage } from '../../app/paths';
import { runtimeBotReference, runtimeBotStatus, selectedRuntimeBot } from '../../app/runtimeContext';
import { StatusTag } from '../../components/StatusTag';
import type { OperatorConsolePageDescriptor } from '../../types';

const QUICK_LINKS = [
  { pageId: 'whatsapp-web', label: 'WhatsApp Web', icon: <MessageSquare size={15} /> },
  { pageId: 'scopes', label: 'Scopes', icon: <Network size={15} /> },
  { pageId: 'groups', label: 'Groups & Communities', icon: <UsersRound size={15} /> },
  { pageId: 'access-permissions', label: 'Access & Permissions', icon: <Shield size={15} /> },
  { pageId: 'chat-archive', label: 'Chat Archive', icon: <Archive size={15} /> },
  { pageId: 'platform-language', label: 'Language', icon: <Languages size={15} /> }
];

export function BotOverviewPage(props: RoutedPageProps): ReactElement {
  const navigate = useNavigate();
  const bots = props.runtimeContext.state?.bots ?? [];
  const selectedBot = selectedRuntimeBot(bots, props.runtimeContext.selectedRuntimeBindingId);

  if (!selectedBot) {
    return <Alert type="info" showIcon message="Select a bot in the header to manage this bot workspace." />;
  }

  const quickLinks = QUICK_LINKS
    .map((link) => ({ ...link, page: props.manifest.modules.flatMap((module) => module.pages).find((page) => page.id === link.pageId) }))
    .filter((link): link is typeof QUICK_LINKS[number] & { page: OperatorConsolePageDescriptor } => Boolean(link.page));

  return (
    <Space direction="vertical" size="large" className="full-width">
      <Card
        title={(
          <Space size="small" wrap>
            <span>{selectedBot.label}</span>
            <StatusTag value={runtimeBotStatus(selectedBot)} positive={['running']} negative={['stopped']} />
          </Space>
        )}
        extra={(
          <Button icon={<RefreshCw size={15} />} onClick={() => void props.runtimeContext.reload()}>
            Refresh
          </Button>
        )}
      >
        <Descriptions bordered size="small" column={1}>
          <Descriptions.Item label="Account">{entityValue(selectedBot.whatsAppAccountDisplayName, selectedBot.whatsAppAccountId)}</Descriptions.Item>
          <Descriptions.Item label="Session">{entityValue(selectedBot.whatsAppSessionDisplayName, selectedBot.whatsAppSessionId)}</Descriptions.Item>
          <Descriptions.Item label="Session state">{selectedBot.whatsAppSessionState ?? 'Unknown'}</Descriptions.Item>
          <Descriptions.Item label="Runtime">{entityValue(selectedBot.label, selectedBot.runtimeBindingId)}</Descriptions.Item>
          <Descriptions.Item label="Env file"><Typography.Text code>{selectedBot.envFile}</Typography.Text></Descriptions.Item>
          <Descriptions.Item label="Endpoint"><Typography.Text copyable>{selectedBot.appBaseUrl}</Typography.Text></Descriptions.Item>
          {selectedBot.task ? <Descriptions.Item label="Task">{selectedBot.task}</Descriptions.Item> : null}
          {runtimeBotReference(selectedBot) ? <Descriptions.Item label="Reference">{runtimeBotReference(selectedBot)}</Descriptions.Item> : null}
        </Descriptions>
      </Card>
      <Card title="Manage">
        <Space wrap>
          {quickLinks.map((link) => (
            <Button key={link.pageId} icon={link.icon} onClick={() => navigate(routeForPage(link.page))}>
              {link.label}
            </Button>
          ))}
        </Space>
      </Card>
    </Space>
  );
}

function entityValue(label: string | null, reference: string): ReactElement {
  const primary = label?.trim() || reference;
  return (
    <Space direction="vertical" size={0} className="full-width">
      <Typography.Text>{primary}</Typography.Text>
      {reference !== primary ? <Typography.Text code copyable type="secondary">{reference}</Typography.Text> : null}
    </Space>
  );
}
