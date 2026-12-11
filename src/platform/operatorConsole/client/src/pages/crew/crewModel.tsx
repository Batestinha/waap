import { crewDisplayName } from '../../app/accountSelection';
import type { ReactElement } from 'react';
import { Tag, Tooltip, Typography } from 'antd';
import { api } from '../../api/client';
import type { RoutedPageProps } from '../../app/routes';

/**
 * Bot Profiles console (user 12-10): pages work on the crew of the bot selected in the rail. A bot outside every crew
 * is a crew of one, addressed by its own binding id.
 */
export type Standing = 'employer' | 'worker' | 'solo';
export interface CrewBot { bindingId: string; name: string; standing: Standing }
export type Departure = 'left' | 'removed' | 'dismantled';
export interface ChatCell { present: boolean; standsAside: boolean; profile: { id: string; name: string; follows: boolean } | null; acts: boolean;
  departure: Departure | null }
/** The WABP fixture flag (12-10): marked on the chat, followed from its community, or a WhatsApp Web canary group. */
export interface FixtureStatus { fixture: boolean; reason: 'marked' | 'community' | 'canary' | null; source: 'operator' | 'creation' | 'grandfathered' | null }
export interface CrewChat { chatId: string; displayName: string; origin: string | null; members: number; cells: Record<string, ChatCell>; distribution: Distribution | null;
  former: boolean; dismantled: { at: string; bindingId: string | null; via: 'group' | 'community' } | null; fixture: FixtureStatus }
export interface CrewUnit { id: string | null; kind: 'COMMUNITY' | 'GROUP' | null; name: string; rootChatId: string | null; members: number; chats: CrewChat[];
  profilesPerBot: Record<string, number>; fixture: boolean }
export interface PersonContext { source: 'GROUP' | 'COMMUNITY' | 'PRIVATE'; label: string; botProfileId: string; unitId: string }
export interface CrewPerson { savedBy: string[]; privateInboundTo: string[]; identityId: string; chatId: string; name: string; units: string[]; asked: boolean;
  cells: Record<string, { standsAside: boolean; contexts: PersonContext[] }> }
export type Distribution = 'crewOrder' | 'synergetic';
export interface CrewChats { crewId: string; distribution: Distribution; bots: CrewBot[]; communities: CrewUnit[]; groups: CrewChat[];
  people: { total: number; rows: CrewPerson[] } }
export interface UnitDetail {
  unit: { id: string; kind: 'COMMUNITY' | 'GROUP'; name: string; rootChatId: string | null; fixture: boolean };

  bots: CrewBot[];
  chats: CrewChat[];
  layout: Record<string, Array<{ botProfileId: string; name: string; chats: string[] }>>;
  plugins: Array<{ pluginId: string; profiles: string[] }>;
  members: { total: number; admins: number; inSeveralChats: number };
  roles: Array<{ role: string; people: number }>;
}

export async function runAction<T>(id: string, body: Record<string, unknown>): Promise<T> {
  return (await api<{ result: T }>(`/api/v1/operator-console/actions/${id}`, { method: 'POST', bodyJson: body })).result;
}

/** The crew of the selected bot: its id for the crew actions, and the bot to act through when one is needed. */
export function useCrew(props: Pick<RoutedPageProps, 'runtimeContext'>, override?: string): { crewId: string; bindingId: string; name: string } | null {
  // The Roster opens one crew by its own id, whatever the header has selected.
  const bindingId = override ?? props.runtimeContext.selectedRuntimeBindingId;
  if (!bindingId) return null;
  const bots = props.runtimeContext.state?.bots ?? [];
  const bot = bots.find(candidate => candidate.runtimeBindingId === bindingId);
  const crew = bot?.crew;
  // The employer first, as in the header's selector (USER 12-11).
  const name = crew ? crewDisplayName(bots.filter(member => member.crew?.crewId === crew.crewId)
    .sort((a, b) => Number(b.crew?.role === 'employer') - Number(a.crew?.role === 'employer') || (a.whatsAppAccountDisplayName ?? a.label).localeCompare(b.whatsAppAccountDisplayName ?? b.label))
    .map(member => member.whatsAppAccountDisplayName ?? member.label))
    : bot?.whatsAppAccountDisplayName ?? bot?.label ?? 'Solo bot';
  return { crewId: crew?.crewId ?? bindingId, bindingId, name };

}

export const ORIGIN_LABEL: Record<string, string> = {
  ROOT: 'Main group', GOVERNOR_DERIVED: 'Linked group', GOVERNOR_ADOPTED: 'Adopted group', DIRECT: 'Group'
};
export const ORIGIN_REASON: Record<string, string> = {
  ROOT: 'Main group of the community', GOVERNOR_DERIVED: 'Linked in WhatsApp', GOVERNOR_ADOPTED: 'Associated by a plugin',
  DIRECT: 'A group of its own'
};

/** What one crew bot does in one chat, as a pill: its profile, "Follows" the community, "Doesn't act" or absent. */
export function ProfileCell(props: { cell: ChatCell | undefined; unitName?: string | undefined }): ReactElement {
  const cell = props.cell;
  if (cell?.departure) return <DepartureTag departure={cell.departure} />;
  if (!cell?.present) return <Typography.Text type="secondary">Not in this group</Typography.Text>;
  if (cell.standsAside) return <Tag className="crew-pill is-none">Doesn't act</Tag>;
  if (!cell.profile) return <Tooltip title="No profile here yet: plugins don't run."><Tag className="crew-pill is-none">No profile</Tag></Tooltip>;
  if (cell.profile.follows) return <Tooltip title={`Follows the community${props.unitName ? ` (${props.unitName})` : ''}: ${cell.profile.name}`}>
    <Tag className="crew-pill is-follow">Follows · {cell.profile.name}</Tag></Tooltip>;
  return <Tag className="crew-pill">{cell.profile.name}</Tag>;
}

export const DEPARTURE_LABEL: Record<Departure, string> = { left: 'Left', removed: 'Removed', dismantled: 'Dismantled' };
const DEPARTURE_REASON: Record<Departure, string> = {
  left: 'The bot left this group.', removed: 'Someone removed the bot from this group.',
  dismantled: 'The bot dismantled this group (removed its members) before leaving.'
};

/** How a bot that was in a chat is gone. */
export function DepartureTag(props: { departure: Departure }): ReactElement {
  return <Tooltip title={DEPARTURE_REASON[props.departure]}>
    <Tag className={`crew-pill is-gone is-${props.departure}`}>{DEPARTURE_LABEL[props.departure]}</Tag></Tooltip>;
}

const FIXTURE_REASON: Record<NonNullable<FixtureStatus['reason']>, string> = {
  marked: 'Marked on this chat', community: 'Follows its community', canary: 'A WhatsApp Web canary group'
};

/** A test group's tag, with why it counts as one. */
export function FixtureTag(props: { status: FixtureStatus | boolean }): ReactElement | null {
  const status = typeof props.status === 'boolean' ? { fixture: props.status, reason: null, source: null } : props.status;
  if (!status.fixture) return null;
  return <Tooltip title={status.reason ? FIXTURE_REASON[status.reason] : 'Test community'}><Tag color="purple">Fixture</Tag></Tooltip>;
}

/** The chats where the crew's bots don't all use the same profile (or don't all act). */
export function profilesDiffer(chat: CrewChat): boolean {
  const present = Object.values(chat.cells).filter(cell => cell.present);
  return present.length > 1 && new Set(present.map(cell => cell.acts ? cell.profile?.id ?? '-' : 'none')).size > 1;
}

export const DISTRIBUTION_LABEL: Record<Distribution, string> = { crewOrder: 'Crew order', synergetic: 'Synergetic' };

export function pagePath(props: Pick<RoutedPageProps, 'manifest'>, pageId: string, fallback: string): string {
  return props.manifest.modules.flatMap(module => module.pages).find(page => page.id === pageId)?.path ?? fallback;
}

/** A plugin's id as people read it: official.event-manager → Event Manager. */
export function pluginName(pluginId: string): string {
  const last = pluginId.split('.').pop() ?? pluginId;
  return last.split('-').map(word => word.charAt(0).toUpperCase() + word.slice(1)).join(' ');
}
