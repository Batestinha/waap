import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Empty, List, Space, Spin, Tag, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';

/** Bot Profiles v2 (user 12-09): profiles are a shared library; this shows every bot that uses one, and where. */
type Usage = { botProfileId: string; bots: Array<{ bindingId: string; name: string; privatePeople: number;
  chats: Array<{ chatId: string; displayName: string; direct: boolean; derived: boolean; acts: boolean }> }> };

export function ProfileUsagePanel(props: { botProfileId: string }): ReactElement {
  const [usage, setUsage] = useState<Usage | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUsage(null); setError(null);
    api<{ result: Usage }>('/api/v1/operator-console/actions/profile.usage', { method: 'POST', bodyJson: { botProfileId: props.botProfileId } })
      .then(response => { if (live) setUsage(response.result); })
      .catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [props.botProfileId]);
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!usage) return <Spin />;
  if (!usage.bots.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No bot uses this profile yet." />;
  return <Space direction="vertical" size="middle" className="full-width">
    {usage.bots.map(bot => <div key={bot.bindingId}>
      <Typography.Text strong>{bot.name}</Typography.Text>
      <Typography.Text type="secondary"> · {bot.chats.length} {bot.chats.length === 1 ? 'group' : 'groups'}
        {bot.privatePeople ? ` · private-only for ${bot.privatePeople} ${bot.privatePeople === 1 ? 'person' : 'people'}` : ''}</Typography.Text>
      <List size="small" dataSource={bot.chats} renderItem={chat => <List.Item>
        <Space wrap>{chat.displayName}
          {chat.derived && !chat.direct ? <Tag color="purple">Follows the community</Tag> : null}
          {!chat.acts ? <Tag>Not acting</Tag> : null}
        </Space>
      </List.Item>} />
    </div>)}
  </Space>;
}
