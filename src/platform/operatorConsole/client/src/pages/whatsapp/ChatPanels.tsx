import { createContext, useContext, useState } from 'react';
import { Alert, Button, Collapse, Select, Space, Typography } from 'antd';
import { PluginAttribution, PluginContribution } from '../../components/PluginContribution';
import { Link, useLocation } from 'react-router-dom';
import { CalendarDays, ChartColumn, Images, Newspaper, Puzzle } from 'lucide-react';
import type { ChatPlacement } from '../../../../chatSurfacesContract';
import type { ControlValueResponse } from '../../types';
import type { WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';
import { withQueryParams } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { AsyncBoundary } from '../../components/AsyncState';
import { OperatorControlBuilderHost } from '../../builders/OperatorControlBuilderHost';
import { PluginConfigEditor } from '../plugins/PluginConfigEditor';
import { ProfileUsagePanel } from '../groups/ProfileUsagePanel';
import { RevokedByPlugins } from '../access/AccessPage';

export type PanelHost = { chatId: string; runtimeBindingId: string; refreshKey: number; onAuthLost: () => void; panels: ChatPlacement[] };
export const ChatPanelsContext = createContext<PanelHost | null>(null);
type Member = { wid: string; identityId: string };
type InlineProps = { host: PanelHost; slot: ChatPlacement; member?: Member | undefined; focusRow?: string | undefined; insideCollapse?: boolean };

export function InlinePanel(props: InlineProps) {
  const { slot } = props;
  const [picked, setPicked] = useState(slot.preferredKey ?? '');
  const context = slot.contexts.find(choice => choice.key === picked)
    ?? (slot.contexts.length === 1 ? slot.contexts[0] : undefined);
  const content = <Space direction="vertical" className="full-width">
    {slot.contexts.length > 1 && <Select className="full-width" aria-label="Community or Bot Profile" showSearch optionFilterProp="label"
      placeholder="Choose a community or Bot Profile" value={picked || null} onChange={setPicked}
      options={slot.contexts.map(choice => ({ value: choice.key, label: choice.label }))} />}
    {context && <ResolvedPanel {...props} key={[props.host.runtimeBindingId, props.host.chatId, context.key, props.member?.identityId].join('|')} selected={context} />}
  </Space>;
  return props.insideCollapse ? content : <PluginContribution name={slot.pluginName}>{content}</PluginContribution>;
}

function ResolvedPanel({ host, slot, selected, member, focusRow }: InlineProps & { selected: ChatPlacement['contexts'][number] }) {
  const { pluginId, pluginName } = slot;
  const { runtimeBindingId, refreshKey, onAuthLost } = host;
  const scopeId = selected.profileId;
  const profile = useOptionalPageData<{ name: string }>(withQueryParams('/api/v1/scopes/detail', { runtimeBindingId, scopeId }), refreshKey, onAuthLost);
  const controls = useOptionalPageData<{ controls: ControlValueResponse[]; locale?: string }>(
    withQueryParams('/api/v1/operator-console/controls', { runtimeBindingId, scopeId, pluginId }), refreshKey, onAuthLost);
  const actions = useOperatorActionRunner(undefined, runtimeBindingId);
  const location = useLocation();
  const inherited = selected.parentChatId && slot.inherit;
  const params = new URLSearchParams(location.search);
  params.set('chatId', selected.parentChatId ?? ''); params.set('panel', 'settings'); params.set('info', 'permissions');
  const common = { runtimeBindingId, scopeId, refreshKey, onAuthLost, pluginId };
  return <AsyncBoundary state={profile}>{owner => <AsyncBoundary state={controls}>{data => {
    const panels = slot.panelIds.flatMap(id => data.controls.filter(control => control.descriptor.id === id));
    return <Space direction="vertical" className="full-width">
      {slot.controlIds.length ? <>
        <Alert type="info" showIcon message={`Shared Bot Profile · ${owner.name}`}
          description="Changes apply to all chats using these settings." />
        <Collapse ghost items={[{ key: 'usage', label: 'See affected chats', children: <ProfileUsagePanel botProfileId={scopeId} /> }]} />
        <PluginConfigEditor {...common} pluginName={pluginName} inlineIds={slot.controlIds} visibleWhen={slot.visibleWhen} memberIdentity={member?.identityId}
          actions={[]} runAction={actions.runAction} controls={data.controls} communityLocale={data.locale ?? 'en'}
          onChanged={() => {}} reloadControls={controls.reload} />
      </> : <Typography.Text type="secondary">{owner.name} · {selected.label}</Typography.Text>}
      {inherited && <Alert type="info" message="This group inherits its community policy."
        description={<Link to={{ pathname: location.pathname, search: params.toString() }}>Manage in {selected.label}</Link>} />}
      {slot.panelIds.length > 0 && !panels.length && <Alert type="warning" message="This tool is unavailable for your account." />}
      {panels.map(panel => <OperatorControlBuilderHost key={panel.descriptor.id}
        context={{ pluginId, runtimeBindingId, scopeId, target: selected.target, targetId: host.chatId, contextKey: selected.key,
          consoleTool: slot.toolId, memberWid: member?.wid, focusRow, formOnly: slot.placement === 'poll', listOnly: slot.placement === 'polls' }}
        controls={data.controls} builderControls={[panel]} config={{}} refreshKey={refreshKey} onAuthLost={onAuthLost}
        onChanged={() => {}} onConfigSaved={() => { throw new Error('Use the settings editor for configuration.'); }} />)}
    </Space>;
  }}</AsyncBoundary>}</AsyncBoundary>;
}

function Restrictions({ host, wid }: { host: PanelHost; wid: string }) {
  const state = useOptionalPageData<Record<string, unknown>>(withQueryParams('/api/v1/permissions', {
    runtimeBindingId: host.runtimeBindingId, locale: navigator.language
  }), host.refreshKey, host.onAuthLost);
  const actions = useOperatorActionRunner(state.reload, host.runtimeBindingId);
  return <AsyncBoundary state={state}>{data => <RevokedByPlugins data={data} wid={wid} runAction={actions.runAction} />}</AsyncBoundary>;
}

export function ChatPanelList({ host, slots, member }: { host: PanelHost; slots: ChatPlacement[]; member?: Member }) {
  const location = useLocation();
  const open = new URLSearchParams(location.search).get('pluginSection');
  const groups = new Map<string, ChatPlacement[]>();
  for (const slot of slots) {
    const list = groups.get(slot.title) ?? [];
    list.push(slot); groups.set(slot.title, list);
  }
  return <div className="chat-panel-list">
    {[...groups].map(([title, list]) => <Collapse key={title} className="plugin-frame plugin-collapse"
      defaultActiveKey={open === title ? [title] : []} items={[{
        key: title, label: title,
        extra: <span className="plugin-attributions">
          {[...new Set(list.map(slot => slot.pluginName))].map(name => <PluginAttribution key={name} name={name} />)}
        </span>,
        children: list.length === 1 ? <InlinePanel host={host} slot={list[0]!} member={member} insideCollapse />
          : <Collapse ghost items={list.map(slot => ({
            key: slot.pluginId + '/' + slot.id, label: slot.pluginName,
            children: <InlinePanel host={host} slot={slot} member={member} insideCollapse />
          }))} />
      }]} />)}
  </div>;
}

export function MemberPanels({ member }: { member: Member }) {
  const host = useContext(ChatPanelsContext);
  if (!host) return null;
  const slots = host.panels.flatMap(slot => {
    if (slot.placement === 'member') return [slot];
    const roles = slot.controlIds.filter(id => id === `plugin.${slot.pluginId}.peopleAndRoles`);
    return roles.length ? [{...slot, title: 'Roles', controlIds: roles}] : [];
  });
  return <Space direction="vertical" className="full-width">
    <Restrictions host={host} wid={member.wid} />
    {slots.length > 0 && <ChatPanelList host={host} slots={slots} member={member} />}
  </Space>;
}

export function integratedPages(host: PanelHost, community: boolean): WhatsAppInfoPage[] {
  const pages: WhatsAppInfoPage[] = [];
  const byPage = new Map<string, ChatPlacement[]>();
  for (const slot of host.panels) {
    if (['member', 'poll', 'chat-menu', 'requests'].includes(slot.placement)) continue;
    const dest = slot.placement === 'media' && !community ? 'chat-settings' : slot.placement;
    const group = byPage.get(dest) ?? [];
    group.push(slot); byPage.set(dest, group);
  }
  const standalone = new Map([['events', CalendarDays], ['polls', ChartColumn], ['news', Newspaper], ['media', Images]]);
  for (const [dest, slots] of byPage) {
    const icon = standalone.get(dest);
    const first = slots[0]!;
    if (icon) pages.push({ id: dest, title: dest === 'media' ? 'Media' : first.title, icon, origin: 'contextual', pluginName: slots.length === 1 ? first.pluginName : undefined,
      content: slots.length === 1 && dest !== 'media' ? <InlinePanel host={host} slot={first} /> : <ChatPanelList host={host} slots={slots} /> });
    else pages.push({ id: 'embedded-' + dest, title: 'Tools', icon: Puzzle, joins: dest, embedded: true,
      content: <ChatPanelList host={host} slots={slots} /> });
  }
  return pages;
}
