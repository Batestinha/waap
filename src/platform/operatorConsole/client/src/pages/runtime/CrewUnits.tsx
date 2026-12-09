import { useEffect, useState, type ReactElement } from 'react';
import { Alert, Card, Empty, Space, Spin, Table, Tag, Typography } from 'antd';
import { api, errorMessage } from '../../api/client';

/**
 * Bot Profiles v2 (user 12-09): communities and groups own their data, members and roles; each crew bot picks its own
 * profile per chat. One card per community or group the crew manages, with what every crew bot uses in each chat.
 */
type UnitChat = { chatId: string; displayName: string; origin: string | null;
  bots: Array<{ bindingId: string; profile: { id: string; name: string; follows: boolean } | null; acts: boolean }> };
type Unit = { id: string | null; kind: string | null; name: string; rootChatId: string | null; members: number; chats: UnitChat[] };

const ORIGIN: Record<string, string> = { ROOT: 'Main group', GOVERNOR_DERIVED: 'Linked group', GOVERNOR_ADOPTED: 'Adopted by the community', DIRECT: '' };

export function CrewUnits(props: { crewId: string; botNames: Record<string, string>; profilesV2: boolean }): ReactElement {
  const [units, setUnits] = useState<Unit[] | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    setUnits(null); setError(null);
    api<{ result: { units: Unit[] } }>('/api/v1/operator-console/actions/crew.units', { method: 'POST', bodyJson: { crewId: props.crewId } })
      .then(response => { if (live) setUnits(response.result.units); })
      .catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [props.crewId]);
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!units) return <Spin />;
  if (!units.length) return <Empty description="This crew manages no groups yet." />;
  const bots = Object.keys(props.botNames);
  return <Space direction="vertical" size="middle" className="full-width">
    {!props.profilesV2 ? <Alert type="info" showIcon message="Bot Profiles is off: communities and groups are shown as they will be once it is switched on." /> : null}
    {units.map(unit => <Card key={unit.id ?? 'none'} size="small" className="crew-card"
      title={<Space wrap>{unit.name}{unit.kind ? <Tag {...(unit.kind === 'COMMUNITY' ? { color: 'blue' } : {})}>{unit.kind === 'COMMUNITY' ? 'Community' : 'Group'}</Tag> : null}</Space>}
      extra={unit.id ? <Typography.Text type="secondary">{unit.members} {unit.members === 1 ? 'member' : 'members'}</Typography.Text> : null}>
      <Table<UnitChat> size="small" pagination={unit.chats.length > 12 ? { pageSize: 12 } : false} rowKey="chatId" dataSource={unit.chats} columns={[
        { title: 'Chat', render: (_, chat) => <Space wrap>{chat.displayName}{chat.origin && ORIGIN[chat.origin] ? <Tag>{ORIGIN[chat.origin]}</Tag> : null}</Space> },
        ...bots.map(bindingId => ({ title: props.botNames[bindingId], key: bindingId, render: (_: unknown, chat: UnitChat) => {
          const bot = chat.bots.find(candidate => candidate.bindingId === bindingId);
          if (!bot?.profile) return <Typography.Text type="secondary">—</Typography.Text>;
          return <Space size={4} wrap>
            <Typography.Text {...(bot.acts ? {} : { type: 'secondary' as const, delete: true })}>{bot.profile.name}</Typography.Text>
            {bot.profile.follows ? <Tag color="purple">follows</Tag> : null}
          </Space>;
        } }))
      ]} />
    </Card>)}
  </Space>;
}
