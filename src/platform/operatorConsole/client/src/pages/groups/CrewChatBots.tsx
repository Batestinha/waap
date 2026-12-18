import { useFeedback, Button, Input, ConfirmationDialog, ComboBox, Space, Switch, Tag, BodyText, TextLink } from "#ui";
import { ConversationRule } from '../runtime/CrewRuleEditor';
import { ProfilePicker } from '../../components/ProfilePicker';
import { useCallback, useEffect, useRef, useState, type ReactElement } from 'react';

import { api, errorMessage } from '../../api/client';

/**
 * Bot Profiles v2 (user 12-09): a group is managed per crew. Every bot of the selected bot's crew, the profile it uses
 * in this group (inherited or individually chosen), and whether it acts here.
 */
type Bot = { bindingId: string; name: string; standing: 'employer' | 'worker' | 'solo'; inheritedCrewId?: string | null; enrollmentStatus: string | null; standsAside: boolean;
  profile: { id: string; name: string; direct: boolean; derived: boolean } | null; acts: boolean; enabledPluginIds: string[] };
type Overview = { chatId: string; crewId: string | null; unit: { id: string; kind: string; name: string; origin: string } | null;
  assignments: Array<{ id: string; profileId: string; name: string; routeKind: string; routeId: string; revision: number }>;
  routeOptions: Array<{ kind: string; id: string; name: string }>;
  bots: Bot[]; sharedPluginIds: string[] };

const ACTION = (id: string) => `/api/v1/operator-console/actions/${id}`;
async function run<T>(id: string, body: Record<string, unknown>): Promise<T> {
  return (await api<{ result: T }>(ACTION(id), { method: 'POST', bodyJson: body })).result;
}

export function CrewChatBots(props: {
  chatId: string;
  displayName: string;
  runtimeBindingId: string;
  profiles: Array<{ value: string; label: string }>;
  onChanged: () => void;
}): ReactElement | null {
  const { toast } = useFeedback();
  const [overview, setOverview] = useState<Overview | null>(null);
  const [busy, setBusy] = useState<string | null>(null);
  const [copyBot, setCopyBot] = useState<Bot | null>(null);
  const [copyName, setCopyName] = useState('');
  const request = useRef(0);
  const load = useCallback(async () => {
    const version = ++request.current;
    try {
      const result = await run<Overview>('chat.crew.overview', { bindingId: props.runtimeBindingId, chatId: props.chatId });
      if (request.current === version) setOverview(result);
    } catch (failure) { if (request.current === version) void toast.error(errorMessage(failure)); }
  }, [toast, props.chatId, props.runtimeBindingId]);
  useEffect(() => { setOverview(null); setCopyBot(null); void load(); return () => { request.current++; }; }, [load]);
  if (!overview) return null;

  const act = async (key: string, work: () => Promise<unknown>, done: string) => {
    setBusy(key);
    try { await work(); void toast.success(done); await load(); props.onChanged(); }
    catch (failure) { void toast.error(errorMessage(failure)); }
    finally { setBusy(null); }
  };
  const choose = (bot: Bot, profileId: string | null, name?: string) => act(`profile:${bot.bindingId}`, async () => {
    await run('chat.profile.select', { bindingId: bot.bindingId, chatId: props.chatId, expectedProfileId: bot.profile?.id ?? null,
      profileId, ...(name ? { copyName: name } : {}) });
    setCopyBot(null);
  }, name ? 'Profile copied and assigned.' : 'Chat profile updated.');
  const standAside = (bot: Bot, standsAside: boolean) => act(`aside:${bot.bindingId}`,
    () => run('chat.crew.stand-aside', { bindingId: bot.bindingId, chatId: props.chatId, standsAside }),
    standsAside ? `${bot.name} no longer acts here.` : `${bot.name} acts here again.`);

  return <Space direction="vertical" size="small" className="full-width crew-chat-bots">
    {overview.crewId && <ConversationRule crewId={overview.crewId} surface="chat" targetId={props.chatId} onChange={() => { void load(); props.onChanged(); }} />}
    <BodyText strong>{overview.crewId ? 'Crew bots in this group' : 'This bot in this group'}</BodyText>

    {overview.unit ? <BodyText type="secondary">
      {overview.unit.kind === 'COMMUNITY'
        ? `Part of the community ${overview.unit.name}${overview.unit.origin === 'ROOT' ? ' (its main group)' : ''}: its data, members and roles are the community's.`
        : `A group of its own: its data, members and roles are this group's.`}
    </BodyText> : null}
    <div className="crew-chat-bot-list">
      {overview.bots.map(bot => <div key={bot.bindingId} className="crew-chat-bot">
        <div className="crew-chat-bot-head">
          <BodyText strong>{bot.name}</BodyText>
          {bot.enrollmentStatus === null ? null : <Space size={6}>
            <Switch size="small" checked={!bot.standsAside} busy={busy === `aside:${bot.bindingId}`} aria-label={`${bot.name} acts here`}
              onChange={on => void standAside(bot, !on)} />
            <BodyText>Acts here</BodyText>
          </Space>}
        </div>
        {bot.enrollmentStatus === null ? <BodyText type="secondary">Not in this group</BodyText>
          : bot.standsAside ? <BodyText type="secondary">{bot.name} does nothing in this group.</BodyText>
          : <>
            <ProfilePicker size="small" className="full-width" placeholder="Choose a profile" options={props.profiles}
              {...(bot.profile ? { value: bot.profile.id } : {})} loading={busy === `profile:${bot.bindingId}`} aria-label={`Profile ${bot.name} uses here`}
              onChange={(value: string) => void choose(bot, value)} />
            <Space wrap size={4}>
              {bot.profile && <Button size="small" variant="link" onClick={() => { setCopyBot(bot); setCopyName(''); }}>Copy and assign</Button>}
              {bot.profile?.derived && !bot.profile.direct ? <Tag color="purple">Follows the community</Tag> : null}
              {bot.inheritedCrewId ? <Tag>Inherited from crew</Tag> : bot.profile?.direct ? <Tag>Individual override</Tag> : null}
              {bot.profile?.direct ? <TextLink onClick={() => void choose(bot, null)}>Clear direct choice</TextLink> : null}
              {bot.enrollmentStatus !== 'ENROLLED' ? <BodyText type="secondary">Not managed yet</BodyText>
                : !bot.profile ? <BodyText type="secondary">No profile: no plugins run here</BodyText> : null}
            </Space>
          </>}
      </div>)}
    </div>
    {overview.assignments.map(assignment => <div key={assignment.id}>
      <BodyText strong>{assignment.name}</BodyText>
      <ComboBox className="full-width" aria-label={`Serving crew or bot for ${assignment.name}`}
        value={assignment.routeKind + '/' + assignment.routeId} loading={busy === assignment.id}
        options={overview.routeOptions.map(option => ({ value: option.kind + '/' + option.id, label: option.name }))}
        onChange={value => {
          const selected = overview.routeOptions.find(option => option.kind + '/' + option.id === value);
          if (selected) void act(assignment.id, () => run('operational.route.move', {
            assignmentId: assignment.id, revision: assignment.revision, routeKind: selected.kind, routeId: selected.id
          }), 'Serving pool updated.');
        }} />
    </div>)}
    <ConfirmationDialog confirm={{ label: "Copy and assign", onPress: () => copyBot?.profile && void choose(copyBot, copyBot.profile.id, copyName.trim()), busy: Boolean(busy), disabled: !copyName.trim() }} title="Copy and assign Bot Profile" open={Boolean(copyBot)} onDismiss={() => setCopyBot(null)}>
      <p>Copy the settings of {copyBot?.profile?.name} and use the new profile for {copyBot?.name} in this chat.</p>
      <Input aria-label="New profile name" placeholder="New profile name" maxLength={120} value={copyName} onChange={event => setCopyName(event.target.value)} />
    </ConfirmationDialog>
  </Space>;
}
