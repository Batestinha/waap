import { useState, type ReactElement } from 'react';
import { Link, useLocation } from 'react-router-dom';
import { Alert, Descriptions, Empty, Select, Button, Space, Spin, Table, Tag, Tooltip, Typography } from 'antd';
import { Bot, FlaskConical, KeyRound, Languages, Network, Puzzle } from 'lucide-react';
import { withQueryParams } from '../../api/client';
import { useDirectoryRead, useOptionalPageData } from '../../app/hooks';
import type { WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';
import type { ChatServing, ServingCrew, ServingMember, ServingProfile } from '../../../../chatServingContract';
import type { ChatSurfaceSettingsSection } from '../../../../chatSurfacesContract';
import { DepartureTag, ORIGIN_REASON, ProfileCell, pluginName, type CrewChat, type UnitDetail } from '../crew/crewModel';

const STANDING: Record<ServingMember['standing'], string> = { employer: 'Employer', worker: 'Worker', solo: 'Solo bot' };
const SOURCE: Record<ServingProfile['source'], string> = { direct: 'Assigned here', community: 'From the community', group: 'From a group', private: 'Private only' };
const LANGUAGE_SOURCE: Record<NonNullable<ServingMember['language']>['source'], string> = {
  chat: 'set for this chat', person: 'the person\'s choice', profile: 'from the Bot Profile', account: 'the bot\'s fallback'
};
const FIXTURE_REASON: Record<string, string> = { marked: 'Marked on this chat', community: 'Follows its community', canary: 'A WhatsApp Web canary group' };

export interface ServingPaths { roster: string; profiles: string; chats: string; personAccess: string }

/** Where to change what Settings shows: the Roster's editor for this chat (USER 12-11: Settings only shows it). */
function rosterLink(paths: ServingPaths, crew: ServingCrew, chatId: string, person: boolean, label = 'Change in Roster'): ReactElement {
  return <Link to={withQueryParams(paths.roster, { crewId: crew.key, tab: person ? 'people' : 'chats', chatId })}>{label}</Link>;
}

function ProfilePill(props: { profile: ServingProfile; bindingId: string; paths: ServingPaths }): ReactElement {
  const source = SOURCE[props.profile.source];
  return <Tooltip title={`${source}${props.profile.via ? ` · ${props.profile.via}` : ''} · open in Bot Profiles`}>
    <Link className={`serving-profile is-${props.profile.source}`}
      to={withQueryParams(props.paths.profiles, { scopeId: props.profile.id, runtimeBindingId: props.bindingId })}>
      {props.profile.name}{props.profile.via ? <span className="serving-profile-via">{`\u00a0· ${props.profile.via}`}</span> : null}
    </Link>
  </Tooltip>;
}

function memberState(member: ServingMember, person: boolean): ReactElement {
  if (member.departure) return <DepartureTag departure={member.departure} />;
  if (!member.present) return <Tag className="crew-pill is-none">{person ? 'No private chat yet' : 'Not in this group'}</Tag>;
  if (member.standsAside) return <Tag className="crew-pill is-none">Doesn't act</Tag>;
  if (!member.profiles.length) return <Tag className="crew-pill is-none">No profile</Tag>;
  return <Tag className="crew-pill is-acts">{person ? 'Can answer' : 'Acts here'}</Tag>;
}

/** Crews → members → profiles, read only, with shortcuts to where each is changed. */
export function ServingView(props: { serving: ChatServing; paths: ServingPaths }): ReactElement {
  const person = props.serving.kind === 'person';
  if (!props.serving.crews.length) return <Empty image={Empty.PRESENTED_IMAGE_SIMPLE}
    description={person ? 'No bot knows this person yet.' : 'No bot of any crew is in this chat.'} />;
  return <div className="serving">
    {props.serving.crews.map(crew => <section key={crew.key} className={`serving-crew${crew.solo ? ' is-solo' : ''}`}>
      <header className="serving-crew-head">
        <Space wrap size={6}>
          <Tag className="context-standing">{crew.solo ? 'Solo bot' : 'Crew'}</Tag>
          <Typography.Text strong>{crew.name}</Typography.Text>
          {crew.distribution && !crew.solo ? <Typography.Text type="secondary">{crew.distribution === 'synergetic' ? 'Synergetic distribution' : 'Crew order'}</Typography.Text> : null}
        </Space>
        <Space size={12} wrap>
          <Link to={withQueryParams(props.paths.roster, { crewId: crew.key })}>Open in Roster</Link>
          {rosterLink(props.paths, crew, props.serving.chatId, person)}
        </Space>
      </header>
      <ul className="serving-members">
        {crew.members.map(member => <li key={member.bindingId} className="serving-member">
          <div className="serving-member-head">
            <span className="serving-member-name"><Bot size={15} aria-hidden /> {member.name}</span>
            <Tag className={`context-standing is-${member.standing}`}>{STANDING[member.standing]}</Tag>
            {memberState(member, person)}
          </div>
          {member.profiles.length ? <div className="serving-profiles">
            {member.profiles.map(profile => <ProfilePill key={profile.id + (profile.via ?? '')} profile={profile} bindingId={member.bindingId} paths={props.paths} />)}
          </div> : null}
          {member.choices?.length ? <Typography.Text type="secondary" className="serving-choices">
            Remembered choices: {member.choices.map(choice => `${pluginName(choice.pluginId)} → ${choice.label}`).join(' · ')}
          </Typography.Text> : null}
        </li>)}
      </ul>
    </section>)}
  </div>;
}

/** The community the chat belongs to, read only (was the Communities & groups page; USER 12-11: in the root's Settings). */
export function CommunitySummary(props: { crewId: string; bindingId: string; unitId: string; refreshKey: number; onAuthLost: () => void; paths: ServingPaths }): ReactElement {
  const { data: detail, error } = useDirectoryRead<UnitDetail>('unit.detail', { crewId: props.crewId, unitId: props.unitId }, props.refreshKey, props.onAuthLost);
  if (error) return <Alert type="error" showIcon message={error} />;
  if (!detail) return <Spin />;
  const community = detail.unit.kind === 'COMMUNITY';
  return <Space direction="vertical" size="middle" className="full-width community-summary">
    <Descriptions size="small" column={1} items={[
      { key: 'chats', label: 'Chats', children: `${detail.chats.length}` },
      { key: 'members', label: 'Members', children: `${detail.members.total}${detail.members.inSeveralChats ? ` · ${detail.members.inSeveralChats} in several chats` : ''}` },
      { key: 'admins', label: 'Group admins', children: String(detail.members.admins) },
      { key: 'roles', label: 'Roles', children: detail.roles.length ? detail.roles.map(role => `${role.role} ${role.people}`).join(' · ') : 'None given' }
    ]} />
    <div>
      <Typography.Text strong>{community ? 'Chats the community owns' : 'Chat'}</Typography.Text>
      {community ? <Typography.Paragraph type="secondary" className="crew-note">They share its members, archive, roles and plugin data.</Typography.Paragraph> : null}
      <Table<CrewChat> size="small" rowKey="chatId" dataSource={detail.chats} pagination={detail.chats.length > 10 ? { pageSize: 10, size: 'small' } : false}
        scroll={{ x: 'max-content' }} columns={[
          { title: 'Chat', key: 'chat', render: (_, chat) => <Link to={withQueryParams(props.paths.chats, { chatId: chat.chatId })}>{chat.displayName}</Link> },
          ...(community ? [{ title: 'Belongs because', key: 'origin', render: (_: unknown, chat: CrewChat) => <Typography.Text type="secondary">{ORIGIN_REASON[chat.origin ?? ''] ?? '—'}</Typography.Text> }] : []),
          ...detail.bots.map(bot => ({ title: bot.name, key: bot.bindingId, render: (_: unknown, chat: CrewChat) => <ProfileCell cell={chat.cells[bot.bindingId]} unitName={detail.unit.name} /> }))
        ]} />
    </div>
    {community ? <div>
      <Typography.Text strong>Profile layout</Typography.Text>
      <Typography.Paragraph type="secondary" className="crew-note">Each bot's profiles here. Members get all of them in their private chats.</Typography.Paragraph>
      <div className="crew-layout-grid">
        {detail.bots.map(bot => {
          const groups = detail.layout[bot.bindingId] ?? [];
          return <div key={bot.bindingId} className="crew-layout-bot">
            <Typography.Text strong>{bot.name}</Typography.Text>
            <Typography.Text type="secondary">{!groups.length ? 'No profile assigned here' : groups.length === 1 ? 'One profile for the whole community' : `${groups.length} profile groups`}</Typography.Text>
            {groups.map(group => <div key={group.botProfileId} className="crew-layout-group">
              <Link className="serving-profile is-direct" to={withQueryParams(props.paths.profiles, { scopeId: group.botProfileId, runtimeBindingId: bot.bindingId })}>{group.name}</Link>
              <Typography.Text type="secondary">{group.chats.join(', ')}</Typography.Text>
            </div>)}
          </div>;
        })}
      </div>
    </div> : null}
    <div>
      <Typography.Text strong>Plugins turned on here</Typography.Text>
      {detail.plugins.length ? <ul className="community-plugins">{detail.plugins.map(plugin => <li key={plugin.pluginId}>
        <Typography.Text>{pluginName(plugin.pluginId)}</Typography.Text> <Typography.Text type="secondary">· {plugin.profiles.join(', ')}</Typography.Text></li>)}</ul>
        : <Typography.Paragraph type="secondary">No profile here turns on a plugin.</Typography.Paragraph>}
    </div>
    <Space wrap>
      <Link to={withQueryParams(props.paths.roster, { tab: 'move', unitId: props.unitId, runtimeBindingId: props.bindingId })}>Transfer responsibility</Link>
      <Link to={withQueryParams(props.paths.roster, { crewId: props.crewId, tab: 'chats' })}>Change profiles in Roster</Link>
    </Space>
  </Space>;
}

/**
 * WABP's pages in a chat's Settings (USER 12-11): read only, after WhatsApp's own. `serving` is the `chat.serving` read.
 */
export function wabpSettingsPages(props: {
  chatId: string; kind: 'personal' | 'group' | 'community'; crewId: string; bindingId: string;
  serving: { data: ChatServing | null; error: string | null }; paths: ServingPaths; refreshKey: number; onAuthLost: () => void;
}): WhatsAppInfoPage[] {
  const serving = props.serving.data;
  const person = props.kind === 'personal';
  const loading = !serving && !props.serving.error;
  const wrap = (content: (data: ChatServing) => ReactElement) => props.serving.error ? <Alert type="error" showIcon message={props.serving.error} />
    : serving ? content(serving) : <Spin />;
  const acting = serving?.crews.flatMap(crew => crew.members).filter(member => member.present && member.acts) ?? [];
  const profileCount = new Set(serving?.crews.flatMap(crew => crew.members.flatMap(member => member.profiles.map(profile => profile.id))) ?? []).size;
  const pages: WhatsAppInfoPage[] = [{
    id: 'bots', title: 'Bots & profiles', icon: Bot, origin: 'wabp',
    detail: loading ? undefined : `${acting.length} ${acting.length === 1 ? 'bot' : 'bots'} · ${profileCount} ${profileCount === 1 ? 'profile' : 'profiles'}`,
    content: wrap(data => <ServingView serving={data} paths={props.paths} />)
  }];
  const unit = serving?.unit;
  if (unit?.kind === 'COMMUNITY') pages.push({
    id: 'community', title: unit.rootChatId === props.chatId ? 'Community' : `Community · ${unit.name}`, icon: Network, origin: 'wabp',
    detail: unit.rootChatId === props.chatId ? undefined : 'Part of it',
    content: <Space direction="vertical" className="full-width">
      {unit.rootChatId && unit.rootChatId !== props.chatId ? <Typography.Text>This group is part of {' '}
        <Link to={withQueryParams(props.paths.chats, { chatId: unit.rootChatId, panel: 'settings', info: 'community' })}>{unit.name}</Link>.</Typography.Text> : null}
      <CommunitySummary crewId={props.crewId} bindingId={props.bindingId} unitId={unit.id} refreshKey={props.refreshKey} onAuthLost={props.onAuthLost} paths={props.paths} />
    </Space>
  });
  if (!person) pages.push({
    id: 'fixture', title: 'Test or production', icon: FlaskConical, origin: 'wabp',
    detail: serving ? serving.fixture.fixture ? 'Test' : 'Production' : undefined,
    content: wrap(data => <Space direction="vertical">
      <Typography.Text>{data.fixture.fixture ? 'A test chat (WABP fixture flag).' : 'A production chat.'}</Typography.Text>
      {data.fixture.reason ? <Typography.Text type="secondary">{FIXTURE_REASON[data.fixture.reason]}{data.fixture.source ? ` · ${data.fixture.source}` : ''}</Typography.Text> : null}
      {data.crews[0] ? rosterLink(props.paths, data.crews[0], props.chatId, false, 'Change in Roster') : null}
    </Space>)
  });
  pages.push({
    id: 'language', title: 'Language', icon: Languages, origin: 'wabp',
    content: wrap(data => <Space direction="vertical" className="full-width">
      {data.crews.flatMap(crew => crew.members.filter(member => member.present).map(member => <Typography.Text key={member.bindingId}>
        <strong>{member.name}</strong>: {member.language ? `${member.language.code} (${LANGUAGE_SOURCE[member.language.source]})` : 'unknown'}
      </Typography.Text>))}
      {data.crews[0] ? rosterLink(props.paths, data.crews[0], props.chatId, person, 'Change in Roster') : null}
    </Space>)
  });
  if (person) pages.push({
    id: 'access', title: 'Access', icon: KeyRound, origin: 'wabp',
    content: wrap(data => <Space direction="vertical">
      <Typography.Text type="secondary">Rights and restrictions are kept per bot.</Typography.Text>
      {data.crews.flatMap(crew => crew.members).map(member => <Link key={member.bindingId}
        to={withQueryParams(props.paths.personAccess, { runtimeBindingId: member.bindingId, person: props.chatId })}>Open access on {member.name}</Link>)}
    </Space>)
  });
  return pages;
}

/** Plugin settings sections (R2): read-only rows the plugin reports, in the Plugins block or inside a native page. */
type SurfaceSettingsContext = { runtimeBindingId: string; chatId: string; returnTo: string; refreshKey: number; onAuthLost: () => void };

export function pluginSettingsPages(sections: ChatSurfaceSettingsSection[], context: SurfaceSettingsContext): WhatsAppInfoPage[] {
  return [...sections].sort((a, b) => a.order - b.order || a.pluginName.localeCompare(b.pluginName)).map(section => ({
    id: `plugin-${section.pluginId}-${section.id}`, title: section.title, icon: Puzzle, origin: 'plugin' as const, pluginName: section.pluginName,
    ...(section.placement === 'own' ? {} : { joins: section.placement }),
    detail: section.summary ?? section.rows[0]?.value,
    ...(section.href ? { href: withQueryParams(section.href, { returnTo: context.returnTo }) } : {}),
    content: <PluginSettingsContent key={`${context.runtimeBindingId}:${context.chatId}:${section.pluginId}:${section.id}:${section.detail?.contextKey}`}
      section={section} context={context} />
  }));
}

function PluginSettingsContent({ section, context }: { section: ChatSurfaceSettingsSection; context: SurfaceSettingsContext }) {
  const location = useLocation();
  const [picked, setPicked] = useState('');
  const choices = section.contextChoices ?? [];
  const selected = choices.find(choice => choice.key === picked) ?? choices.find(choice => choice.key === section.detail?.contextKey) ?? (choices.length === 1 ? choices[0] : undefined);
  const state = useOptionalPageData<{ summary?: string; rows: ChatSurfaceSettingsSection['rows'] }>(section.detail && selected
    ? withQueryParams('/api/v1/operator-console/chat-surfaces/detail', {
      ...section.detail, contextKey: selected.key, runtimeBindingId: context.runtimeBindingId, chatId: context.chatId
    }) : null, context.refreshKey, context.onAuthLost);
  const links = selected?.links ?? section.links ?? [];
  const rows = state.data?.rows ?? section.rows;
  return <div className="plugin-settings-section">
      {choices.length > 1 ? <Select aria-label="Community or Bot Profile" placeholder="Choose a community or Bot Profile"
        className="full-width" optionFilterProp="label" showSearch value={selected?.key ?? null}
        options={choices.map(choice => ({ value: choice.key, label: choice.label }))} onChange={setPicked} /> : null}
      {state.loading ? <Spin /> : null}
      {state.error ? <Alert showIcon type="error" message="Plugin details are unavailable" description={state.error}
        action={<Button onClick={state.reload}>Retry</Button>} /> : null}
      {state.data?.summary ? <Typography.Paragraph>{state.data.summary}</Typography.Paragraph> : null}
      {section.description ? <Typography.Paragraph type="secondary">{section.description}</Typography.Paragraph> : null}
      <dl className="plugin-settings-rows">{rows.map((row, index) => <div key={row.label + index}>
        <dt>{row.label}</dt><dd>{row.value}{row.hint ? <small>{row.hint}</small> : null}</dd>
      </div>)}</dl>
      {links.length ? <Space wrap>{links.map(link => <Link key={link.href} data-chat-return={section.id + link.href}
        to={withQueryParams(link.href, { returnTo: location.pathname + location.search })}>{link.label}</Link>)}</Space> : null}
    </div>;
}
