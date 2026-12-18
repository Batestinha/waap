import { useState } from 'react';
import { BookOpen, MessageCircle, MessagesSquare, Smile, Sprout, Sticker } from "../components/ActionSymbols";
import { ChevronDown } from "#ui/icons";
import { Button } from '#ui';
import { assistantReplyStyleFields, configuredReplyStyle } from '../../../../nlAssistant/replyStyle';
import { groupExpression, type GroupExpression } from '../../../../nlAssistant/personalityExpressions';
import type { ConsolePersonalityPractice, ConsolePersonalityState } from '../../../types';
import { EmptyState, FilterBar, RowIcon } from '../components/modern';
import { PersonalityHabitEvidence } from './PersonalityHabitEvidence';

const categories = {
  humour: { label: 'Humour', Icon: Smile },
  style: { label: 'Conversation style', Icon: MessagesSquare },
  sticker: { label: 'Sticker use', Icon: Sticker },
  reply: { label: 'Reply feedback', Icon: MessageCircle },
  term: { label: 'Local vocabulary', Icon: BookOpen }
} as const;

const conversationDetails: Record<string, { observation: string; field?: keyof typeof assistantReplyStyleFields }> = {
  'conversation|informal': { observation: 'Members use informal greetings and address the group conversationally.', field: 'tone' },
  'conversation|warm': { observation: 'Members thank, congratulate or say goodbye to one another warmly.', field: 'warmth' },
  'conversation|upbeat': { observation: 'Members use exclamations to encourage one another.', field: 'enthusiasm' },
  'conversation|emoji': { observation: 'Members include emoji alongside words in their messages.', field: 'emoji' },
  'conversation|lists': { observation: 'Members organize several items into bulleted or numbered lists.', field: 'lists' },
  'conversation|brief_replies': { observation: 'Members answer an earlier message in six words or fewer.' },
  'conversation|stickers_as_replies': { observation: 'Members reply directly to a group message with a sticker.' },
  'conversation|standalone_stickers': { observation: 'Members send stickers as standalone messages in the group.' }
};

const expressionUse: Record<GroupExpression['use'], string> = {
  greeting: 'to open a conversation', agreement: 'to agree or join in', thanks: 'to thank someone',
  farewell: 'to say goodbye', laughter: 'to express laughter'
};

function supportingCount(value: number, noun: string) {
  return value.toLocaleString() + ' ' + noun + (value === 1 ? '' : 's');
}

function HabitCard({ habit, style, state, endpoint, version }: {
  habit: ConsolePersonalityPractice; style: ReturnType<typeof configuredReplyStyle>; state: ConsolePersonalityState; endpoint: string; version: number;
}) {
  const [expanded, setExpanded] = useState(false);
  const { Icon, label } = categories[habit.kind];
  const detail = conversationDetails[habit.key];
  const field = detail?.field;
  const definition = field && assistantReplyStyleFields[field];
  const setting = field && definition?.options.find(([value]) => value === style?.[field])?.[1];
  const expression = groupExpression(habit.key);
  const observation = expression ? `Members use “${expression.wording}” ${expressionUse[expression.use]}.` : habit.detail ?? detail?.observation ?? (habit.kind === 'term'
    ? 'Members have supplied an expression and its meaning for this Bot Profile.'
    : habit.kind === 'reply' ? 'Group feedback on assistant replies contributed to this habit.' : 'This pattern recurs in group conversations.');
  return <details className="personality-habit" onToggle={event => setExpanded(event.currentTarget.open)}>
    <summary>
      <RowIcon><Icon size={17} aria-hidden /></RowIcon>
      <span className="personality-habit-copy">
        <strong>{habit.label}</strong>
        <span>{supportingCount(habit.people, 'member')} · {supportingCount(habit.days, 'day')}</span>
      </span>
      <ChevronDown className="personality-chevron" size={15} aria-hidden />
    </summary>
    <div className="personality-habit-detail">
      <strong>{label}</strong>
      <p>{observation}</p>
      {setting && definition && <p className="personality-habit-override">Your {definition.label.toLowerCase()} setting is {setting}. It takes priority in replies.</p>}
      {habit.kind === 'sticker' && <p>This guides placement when the assistant has a requested sticker to send.</p>}
      <p>Evidence score <b>{habit.score.toLocaleString()}</b>. {habit.key.startsWith('humour|boundary|') || habit.key.startsWith('humour|subject|')
        ? 'An explicit request from one member is enough to keep this situation serious.'
        : habit.kind === 'style' || habit.kind === 'sticker' || habit.kind === 'humour'
        ? 'Recurring patterns qualify with support from at least 3 members on 3 days and a score of 8 or more.'
        : 'Feedback and vocabulary qualify with support from at least 2 members on 2 days and a score of 3 or more.'}</p>
      {expanded && state.expected && <PersonalityHabitEvidence key={JSON.stringify([version, state.expected, state.historyGroupIds, state.imports[0]?.id])}
        endpoint={endpoint} profileId={state.expected.id} habit={habit} groups={state.groups} />}
    </div>
  </details>;
}

const modeHelp: Record<ConsolePersonalityState['mode'], string> = {
  ACTIVE: 'Established habits can guide replies in covered groups and members’ private chats.',
  REVIEW: 'Review mode collects evidence. Established habits can guide replies when you switch to Active.',
  PAUSED: 'Learning is paused. Saved habits are available to inspect.',
  OFF: 'Turn on learning in Learning settings to begin collecting group patterns.'
};

export function PersonalityHabits({ state, replyStyle, endpoint, version = 0 }: {
  state: ConsolePersonalityState; replyStyle: unknown; endpoint: string; version?: number;
}) {
  const [query, setQuery] = useState('');
  const search = query.trim().toLocaleLowerCase();
  const visible = state.practices.filter(habit =>
    [habit.label, categories[habit.kind].label, habit.key].some(text => text.toLocaleLowerCase().includes(search)));
  const style = configuredReplyStyle(replyStyle);
  return <section className="personality-habits" aria-label="Learned habits">
    <div className="personality-habits-heading">
      <div><h3>Learned habits</h3><p>{modeHelp[state.mode]}</p></div>
      {state.practices.length > 0 && <FilterBar query={query} onQuery={setQuery} placeholder="Find a habit" />}
    </div>
    {state.practices.length === 0 ? <EmptyState compact icon={<Sprout size={20} />} title="No habits recorded yet"
      description={state.mode === 'OFF' || state.mode === 'PAUSED' ? undefined : state.conversationLearning
        ? 'Patterns appear here automatically as the assistant reviews group conversations and feedback.'
        : 'Habits appear here as members give the assistant feedback in group chats.'} />
      : visible.length === 0 ? <EmptyState compact title="No matching habits" action={<Button size="small" onClick={() => setQuery('')}>Clear search</Button>} />
      : [true, false].map(established => {
        const habits = visible.filter(habit => habit.established === established);
        if (!habits.length) return null;
        const title = established ? 'Established' : 'Developing';
        return <section key={title} aria-label={title} className="personality-habit-group">
          <h4>{title} <span>{habits.length}</span></h4>
          <div className="personality-habit-grid">{habits.map(habit => <HabitCard key={habit.key} habit={habit} style={style}
            state={state} endpoint={endpoint} version={version} />)}</div>
        </section>;
      })}
  </section>;
}
