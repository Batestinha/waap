import { useCallback, useEffect, useState, type ReactElement } from 'react';
import { Alert, Button, Card, Descriptions, Empty, List, Space, Spin, Table, Tag, Typography } from 'antd';
import { useNavigate, useSearchParams } from 'react-router-dom';
import { ArrowLeft } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { errorMessage, withQueryParams } from '../../api/client';
import { FixtureTag, ORIGIN_REASON, ProfileCell, pagePath, runAction, useCrew, type CrewChat, type CrewChats, type CrewUnit, type UnitDetail } from './crewModel';

/**
 * Bot Profiles console (user 12-10, mockup "Community"): the crew's communities and groups. A community owns its main
 * group, its linked groups and the groups Community Governor adopted: they share its members, archive, roles and plugin
 * data. Each crew bot's profiles here form its layout (one profile, or profile groups).
 */
export function UnitsPage(props: RoutedPageProps): ReactElement {
  const crew = useCrew(props);
  const [params] = useSearchParams();
  const unitId = params.get('unitId') ?? '';
  if (!crew) return <Alert type="info" showIcon message="Choose a crew or a bot in the rail." />;
  return unitId ? <UnitView {...props} crewId={crew.crewId} bindingId={crew.bindingId} unitId={unitId} /> : <UnitList {...props} crewId={crew.crewId} bindingId={crew.bindingId} crewName={crew.name} />;
}

function UnitList(props: RoutedPageProps & { crewId: string; bindingId: string; crewName: string }): ReactElement {
  const navigate = useNavigate();
  const [data, setData] = useState<CrewChats | null>(null);
  const [error, setError] = useState<string | null>(null);
  useEffect(() => {
    let live = true;
    runAction<CrewChats>('crew.chats', { crewId: props.crewId, peopleLimit: 1 })
      .then(result => { if (live) setData(result); }).catch((failure: unknown) => { if (live) setError(errorMessage(failure)); });
    return () => { live = false; };
  }, [props.crewId, props.refreshKey]);
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!data) return <Spin />;
  const open = (unitId: string) => navigate(withQueryParams(props.page.path, { unitId, runtimeBindingId: props.bindingId }));
  return <div className="crew-page">
    <Typography.Title level={3}>Communities &amp; groups</Typography.Title>
    <Typography.Paragraph type="secondary">What {props.crewName} manages. A community owns its chats: they share its members, archive, roles and plugin data. Each group outside a community stands on its own.</Typography.Paragraph>
    <div className="crew-unit-grid">
      {data.communities.map(unit => <UnitCard key={unit.id ?? unit.name} unit={unit} onOpen={unit.id ? () => open(unit.id!) : undefined} />)}
    </div>
    {data.groups.length ? <Card size="small" className="crew-section" title="Groups">
      <List dataSource={data.groups} renderItem={chat => <List.Item extra={<Typography.Text type="secondary">{chat.members} members</Typography.Text>}>
        <Typography.Text strong>{chat.displayName}</Typography.Text>
      </List.Item>} />
    </Card> : null}
    {!data.communities.length && !data.groups.length ? <Empty description="This crew manages no communities or groups yet." /> : null}
  </div>;
}

function UnitCard(props: { unit: CrewUnit; onOpen?: (() => void) | undefined }): ReactElement {
  return <Card size="small" className="crew-section" title={<Space wrap><Tag color="blue">Community</Tag>{props.unit.name}<FixtureTag status={props.unit.fixture} /></Space>}
    extra={props.onOpen ? <Button type="link" onClick={props.onOpen}>Open</Button> : null}>
    <Typography.Text type="secondary">{props.unit.chats.length} chats · {props.unit.members} members</Typography.Text>
  </Card>;
}

function UnitView(props: RoutedPageProps & { crewId: string; bindingId: string; unitId: string }): ReactElement {
  const navigate = useNavigate();
  const [detail, setDetail] = useState<UnitDetail | null>(null);
  const [error, setError] = useState<string | null>(null);
  const load = useCallback(async () => {
    try { setError(null); setDetail(await runAction<UnitDetail>('unit.detail', { crewId: props.crewId, unitId: props.unitId })); }
    catch (failure) { setError(errorMessage(failure)); }
  }, [props.crewId, props.unitId]);
  useEffect(() => { void load(); }, [load, props.refreshKey]);
  const back = <Button type="text" icon={<ArrowLeft size={16} />} onClick={() => navigate(withQueryParams(props.page.path, { runtimeBindingId: props.bindingId }))}>All communities &amp; groups</Button>;
  if (error) return <Space direction="vertical">{back}<Alert type="error" showIcon message={error} /></Space>;
  if (!detail) return <Spin />;
  const community = detail.unit.kind === 'COMMUNITY';
  const chatsPath = pagePath(props, 'crew-chats', '/crew/chats');
  return <div className="crew-page">
    {back}
    <div className="crew-page-head">
      <div>
        <Space><Tag color={community ? 'blue' : 'default'}>{community ? 'Community' : 'Group'}</Tag>
          {community ? <Typography.Text type="secondary">Its chats are decided by Community Governor</Typography.Text> : null}</Space>
        <Space wrap><Typography.Title level={3}>{detail.unit.name}</Typography.Title><FixtureTag status={detail.unit.fixture} /></Space>
        <Typography.Text type="secondary">{detail.chats.length} {detail.chats.length === 1 ? 'chat' : 'chats'} · {detail.members.total} members</Typography.Text>
      </div>
    </div>
    <div className="crew-unit-layout">
      <div className="crew-unit-main">
        <Card size="small" className="crew-section" title={<Space wrap><span>{community ? 'Chats the community owns' : 'Chat'}</span>
          {community ? <Typography.Text type="secondary">they share its members, archive, roles and plugin data</Typography.Text> : null}</Space>}>
          <Table<CrewChat> size="small" rowKey="chatId" dataSource={detail.chats} pagination={detail.chats.length > 20 ? { pageSize: 20, size: 'small' } : false}
            scroll={{ x: 'max-content' }} onRow={chat => ({ onClick: () => navigate(withQueryParams(chatsPath, { runtimeBindingId: props.bindingId, chatId: chat.chatId })), style: { cursor: 'pointer' } })}
            columns={[
              { title: 'Chat', key: 'chat', render: (_, chat) => <div className="crew-chat-name"><Typography.Text strong>{chat.displayName}</Typography.Text>
                <Typography.Text type="secondary">{chat.members} members</Typography.Text></div> },
              ...(community ? [{ title: 'Belongs because', key: 'origin', width: 260, render: (_: unknown, chat: CrewChat) => <Typography.Text type="secondary">{ORIGIN_REASON[chat.origin ?? ''] ?? '—'}</Typography.Text> }] : []),
              ...detail.bots.map(bot => ({ title: bot.name, key: bot.bindingId, render: (_: unknown, chat: CrewChat) => <ProfileCell cell={chat.cells[bot.bindingId]} unitName={detail.unit.name} /> }))
            ]} />
        </Card>
        {community ? <Card size="small" className="crew-section" title={<Space wrap><span>Profile layout</span>
          <Typography.Text type="secondary">each bot's profiles here; members get all of them in their private chats</Typography.Text></Space>}>
          <div className="crew-layout-grid">
            {detail.bots.map(bot => {
              const groups = detail.layout[bot.bindingId] ?? [];
              return <div key={bot.bindingId} className="crew-layout-bot">
                <Typography.Text strong>{bot.name}</Typography.Text>
                <Typography.Text type="secondary">{!groups.length ? "Doesn't act in this community" : groups.length === 1 ? 'One profile for the whole community' : `${groups.length} profile groups`}</Typography.Text>
                {groups.map(group => <div key={group.botProfileId} className="crew-layout-group">
                  <Tag className="crew-pill">{group.name}</Tag>
                  <Typography.Text type="secondary">{group.chats.join(', ')}</Typography.Text>
                </div>)}
              </div>;
            })}
          </div>
          <Typography.Paragraph type="secondary" className="crew-note">To change a bot's profile in one chat, open the chat on the Chats page. Community Governor's next release sets the layout here.</Typography.Paragraph>
        </Card> : null}
      </div>
      <div className="crew-unit-side">
        <Card size="small" className="crew-section" title="Plugins turned on here">
          {detail.plugins.length ? <List size="small" dataSource={detail.plugins} renderItem={plugin => <List.Item>
            <Space direction="vertical" size={0}><Typography.Text>{pluginName(plugin.pluginId)}</Typography.Text>
              <Typography.Text type="secondary">{plugin.profiles.join(', ')}</Typography.Text></Space>
          </List.Item>} /> : <Typography.Text type="secondary">No profile here turns on a plugin.</Typography.Text>}
          <Typography.Paragraph type="secondary" className="crew-note">Each bot keeps its own plugin data for now; the crew's shared copy comes with a later release.</Typography.Paragraph>
        </Card>
        <Card size="small" className="crew-section" title="At a glance">
          <Descriptions size="small" column={1} items={[
            { key: 'members', label: 'Members', children: `${detail.members.total}${detail.members.inSeveralChats ? ` · ${detail.members.inSeveralChats} in several chats` : ''}` },
            { key: 'admins', label: 'Group admins', children: String(detail.members.admins) },
            { key: 'roles', label: 'Roles', children: detail.roles.length ? detail.roles.map(role => `${role.role} ${role.people}`).join(' · ') : 'None given' }
          ]} />
        </Card>
      </div>
    </div>
  </div>;
}

function pluginName(pluginId: string): string {
  const last = pluginId.split('.').pop() ?? pluginId;
  return last.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}
