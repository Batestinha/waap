import type { ReactElement, ReactNode } from 'react';
import { Tag, Typography } from '@m3/ui';
import {
  CalendarDays, Clock, CloudSun, MapPin, MessageCircleQuestionMark, MessagesSquare, Pencil, Send, Settings, Ticket, Users, Vote
} from 'lucide-react';
import type { StructuredIcon, StructuredPreviewBlock } from '../../../../../../../packages/plugin-sdk/src/structured-list';
import type { WhatsAppTextSurface } from '../../../../../../../packages/plugin-sdk/src/text-surfaces';
import { TextSurfaceCounter } from '../../components/GuidedBuilder';
import { StandInText } from '../../components/StandInText';
import { withoutStandInMarks } from '../../components/standIn';

/** The console's semantic icon set for timeline stages (STRUCTURED_ICONS). */
const STAGE_ICONS: Record<StructuredIcon, typeof Users> = {
  people: Users, question: MessageCircleQuestionMark, place: MapPin, time: Clock, poll: Vote, group: MessagesSquare, invite: Send, card: Ticket,
  edit: Pencil, calendar: CalendarDays, weather: CloudSun, settings: Settings
};

export function StageIcon({ icon }: { icon: StructuredIcon }): ReactElement {
  const Icon = STAGE_ICONS[icon];
  return <Icon size={16} aria-hidden />;
}

export interface PreviewText { text: string; invalid?: boolean | undefined }
export interface PreviewAnswer { label: string; choices?: Array<{ label: string; chosen: boolean }> | undefined; unavailable?: boolean | undefined }

/** What a preview reads: texts of the item (or of a step's row) rendered with the sample event. */
export interface PreviewSource {
  text(path: string): PreviewText | undefined;
  rows(path: string): PreviewSource[];
  flag(path: string): boolean;
  /** The member's sample answer to a variable (a step's own variable when omitted). */
  answer(token?: string): PreviewAnswer | undefined;
  /** A note's {path} references filled in; missing ones read "…". */
  note(text: string): string;
}

function Shown({ value, empty }: { value: PreviewText | undefined; empty: string }): ReactElement {
  if (!value || !value.text.trim()) return <Typography.Text type="secondary" italic>{empty}</Typography.Text>;
  return <span className={value.invalid ? 'structured-preview-invalid' : undefined}><StandInText text={value.text} /></span>;
}

function Counter({ surface, value }: { surface: WhatsAppTextSurface; value: PreviewText | undefined }): ReactElement | null {
  return value && !value.invalid ? <TextSurfaceCounter surface={surface} text={withoutStandInMarks(value.text)} /> : null;
}

function Bubble({ from, children }: { from: 'bot' | 'member'; children: ReactNode }): ReactElement {
  return <div className={`structured-preview-bubble is-${from}`}>{children}</div>;
}

export function PreviewBlock({ block, source }: { block: StructuredPreviewBlock; source: PreviewSource }): ReactElement | null {
  switch (block.kind) {
    case 'message': {
      const value = source.text(block.text);
      return <Bubble from={block.from ?? 'bot'}><Shown value={value} empty="No message" /></Bubble>;
    }
    case 'reply': {
      const answer = source.answer(block.variable);
      if (!answer) return null;
      if (answer.unavailable) return <Bubble from="member"><Typography.Text type="secondary" italic>No answer</Typography.Text></Bubble>;
      return <div className="structured-preview-reply">
        {answer.choices?.length ? <div className="structured-preview-choices">{answer.choices.map((choice, index) =>
          <Tag key={index} {...(choice.chosen ? { color: 'green' } : {})}>{choice.label}</Tag>)}</div> : null}
        <Bubble from="member"><StandInText text={answer.label} /></Bubble>
      </div>;
    }
    case 'poll': {
      const question = source.text(block.question);
      const options = source.rows(block.options.list).map((row) => row.text(block.options.label));
      return <div className="structured-preview-poll">
        <strong><Shown value={question} empty="No poll question" /></strong>
        <Typography.Text type="secondary">{block.multiple && source.flag(block.multiple) ? 'Select one or more' : 'Select one'}</Typography.Text>
        <ul>{options.map((option, index) => <li key={index}><span className="structured-preview-radio" /><Shown value={option} empty="Empty choice" /></li>)}</ul>
        <Counter surface="poll-question" value={question} />
      </div>;
    }
    case 'group': {
      const name = source.text(block.name);
      const description = block.description ? source.text(block.description) : undefined;
      return <div className="structured-preview-group">
        <div className="structured-preview-avatar"><MessagesSquare size={18} /></div>
        <div className="structured-preview-group-text">
          <strong><Shown value={name} empty="No group name" /></strong>
          {block.description ? <Typography.Text type="secondary"><Shown value={description} empty="No description" /></Typography.Text> : null}
          <Counter surface="group-name" value={name} />
          {block.description ? <Counter surface="group-description" value={description} /> : null}
        </div>
      </div>;
    }
    case 'card': {
      const title = source.text(block.title);
      const body = block.body ? source.text(block.body) : undefined;
      const reply = block.reply ? source.text(block.reply) : undefined;
      return <div className="structured-preview-card-wrap">
        <div className="structured-preview-card">
          <div className="structured-preview-card-title"><CalendarDays size={16} /><strong><Shown value={title} empty="No title" /></strong></div>
          {body ? <Shown value={body} empty="" /> : null}
        </div>
        {reply && reply.text.trim() ? <Bubble from="bot"><Shown value={reply} empty="" /></Bubble> : null}
      </div>;
    }
    case 'calendar-entry': {
      const title = source.text(block.title);
      const description = block.description ? source.text(block.description) : undefined;
      return <div className="structured-preview-calendar">
        <CalendarDays size={16} />
        <div><strong><Shown value={title} empty="No title" /></strong>
          {block.description ? <div><Typography.Text type="secondary"><Shown value={description} empty="No description" /></Typography.Text></div> : null}</div>
      </div>;
    }
    case 'note':
      return <Typography.Text type="secondary" className="structured-preview-note">{source.note(block.text)}</Typography.Text>;
  }
}

export function PreviewBlocks({ blocks, source }: { blocks: readonly StructuredPreviewBlock[] | undefined; source: PreviewSource }): ReactElement | null {
  if (!blocks?.length) return null;
  return <div className="structured-preview">{blocks.map((block, index) => <PreviewBlock key={index} block={block} source={source} />)}</div>;
}
