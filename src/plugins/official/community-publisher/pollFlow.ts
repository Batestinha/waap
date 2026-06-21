import type { FlowPromptLock, FlowSessionSnapshot } from '../../../adminBot/flows/flowEngine';
import type { FlowDefinition } from '../../../adminBot/flows/flowTypes';
import type { OfficialPluginCommandRuntime } from '../shared';
import { makeId } from '../shared';
import { parsePublisherConfig, type PublisherConfig } from './config';
import { COMMUNITY_PUBLISHER_PLUGIN_ID } from './manifest';
import {
  getPublisherPollDraft,
  PUBLISHER_POLL_CLOSE_JOB,
  savePublisherPoll,
  type PublisherPollDraftMetadata,
  type PublisherPollRecord
} from './pollStore';
import { withAttribution } from './publishing';

const FLOW_TYPE = `${COMMUNITY_PUBLISHER_PLUGIN_ID}.pollDraft`;
const CONFIRM_STEP_ID = 'confirm';

export const PUBLISHER_POLL_CONFIRM_PURPOSE = `flow.${FLOW_TYPE}.${CONFIRM_STEP_ID}`;

interface PollDraftTransport {
  validatePollContent(question: string, options: string[]): Promise<{
    titleFits: boolean;
    optionsFit: boolean;
  }>;
  sendPoll(chatId: string, question: string, options: string[]): Promise<{
    messageId?: string | undefined;
  }>;
}

export function createPublisherPollFlowDefinition(): FlowDefinition {
  return {
    flowType: FLOW_TYPE,
    initialStepId: 'question',
    context: 'either',
    timeoutMinutes: 45,
    completionReply: 'Poll draft received. I will publish it if the confirmation was approved.',
    steps: {
      question: {
        id: 'question',
        kind: 'text',
        prompt: 'Poll question',
        nextStepId: 'options'
      },
      options: {
        id: 'options',
        kind: 'text',
        prompt: 'Poll options. Send one option per line, or separate them with |.',
        nextStepId: 'deadline'
      },
      deadline: {
        id: 'deadline',
        kind: 'text',
        prompt: 'Voting deadline. Use an ISO date/time with timezone, for example 2026-07-01T18:00:00+01:00.',
        nextStepId: 'outing'
      },
      outing: {
        id: 'outing',
        kind: 'choice',
        prompt: 'Is this poll organizing an outing?',
        options: [
          { label: 'Yes', value: true },
          { label: 'No', value: false }
        ],
        nextStepId: CONFIRM_STEP_ID,
        nextStepIdByValue: {
          true: 'outingDate',
          false: CONFIRM_STEP_ID
        }
      },
      outingDate: {
        id: 'outingDate',
        kind: 'text',
        prompt: 'Outing date/time. Use an ISO date/time with timezone.',
        nextStepId: 'outingLocation'
      },
      outingLocation: {
        id: 'outingLocation',
        kind: 'text',
        prompt: 'Outing location',
        nextStepId: 'attendingOption'
      },
      attendingOption: {
        id: 'attendingOption',
        kind: 'text',
        prompt: 'Which poll option means attending? Reply with its option number or exact text.',
        nextStepId: CONFIRM_STEP_ID
      },
      confirm: {
        id: CONFIRM_STEP_ID,
        kind: 'choice',
        prompt: 'Publish this poll?',
        options: [
          { label: 'Publish', value: 'publish' },
          { label: 'Cancel', value: 'cancel' }
        ]
      }
    }
  };
}

export function isPublisherPollDraftSnapshot(snapshot: FlowSessionSnapshot | undefined): snapshot is FlowSessionSnapshot {
  return snapshot?.flowType === FLOW_TYPE;
}

export function publisherPollDraftWasConfirmed(lock: FlowPromptLock): boolean {
  return lock.purpose === PUBLISHER_POLL_CONFIRM_PURPOSE &&
    lock.selectedOptions.some((option) => option.number === 1);
}

export async function publishPollDraft(input: {
  runtime: OfficialPluginCommandRuntime;
  snapshot: FlowSessionSnapshot;
  pollTransport: PollDraftTransport;
}): Promise<{ ok: true; record: PublisherPollRecord; text: string } | { ok: false; text: string }> {
  const scopeId = input.snapshot.scopeId;
  if (!scopeId) {
    return { ok: false, text: 'Poll draft lost its managed scope. Start again from a managed community.' };
  }
  const draft = await getPublisherPollDraft(input.runtime.dataStore, scopeId, input.snapshot.id);
  if (!draft) {
    return { ok: false, text: 'Poll draft metadata was not found. Start again.' };
  }
  const config = parsePublisherConfig(await input.runtime.configFor(scopeId, draft.actorWid));
  const ready = await publisherReady(config);
  if (!ready.ok) {
    return ready;
  }
  const parsed = await parseDraft(input.snapshot, draft, config, input.runtime);
  if (!parsed.ok) {
    return parsed;
  }

  const contentValidation = await input.pollTransport.validatePollContent(parsed.value.attributedQuestion, parsed.value.options);
  if (!contentValidation.titleFits || !contentValidation.optionsFit) {
    return { ok: false, text: 'Poll content exceeds WhatsApp poll limits. Start again with shorter text.' };
  }

  const sent = await input.pollTransport.sendPoll(
    ready.announcementGroupWid,
    parsed.value.attributedQuestion,
    parsed.value.options
  );
  if (!sent.messageId) {
    return { ok: false, text: 'WhatsApp did not return a poll message id. Poll tracking was not started.' };
  }

  const now = new Date().toISOString();
  const record: PublisherPollRecord = {
    id: makeId('poll'),
    scopeId,
    announcementGroupWid: ready.announcementGroupWid,
    actorWid: draft.actorWid,
    ...(draft.actorLabel ? { actorLabel: draft.actorLabel } : {}),
    sourceChatId: draft.sourceChatId,
    ...(draft.sourceMessageId ? { sourceMessageId: draft.sourceMessageId } : {}),
    flowSessionId: input.snapshot.id,
    pollWaMsgId: sent.messageId,
    question: parsed.value.question,
    attributedQuestion: parsed.value.attributedQuestion,
    options: parsed.value.options,
    deadlineAt: parsed.value.deadlineAt.toISOString(),
    outing: parsed.value.outing,
    status: 'open',
    createdAt: now,
    updatedAt: now
  };
  await savePublisherPoll(input.runtime.dataStore, record);
  await input.runtime.enqueuePluginJob({
    jobName: PUBLISHER_POLL_CLOSE_JOB,
    scopeId,
    payload: { pollId: record.id },
    runAt: parsed.value.deadlineAt,
    dedupeKey: `${PUBLISHER_POLL_CLOSE_JOB}:${scopeId}:${record.id}`
  });

  return {
    ok: true,
    record,
    text: `Poll published. Voting closes at ${record.deadlineAt}.`
  };
}

async function parseDraft(
  snapshot: FlowSessionSnapshot,
  draft: PublisherPollDraftMetadata,
  config: PublisherConfig,
  runtime: OfficialPluginCommandRuntime
): Promise<{
  ok: true;
  value: {
    question: string;
    attributedQuestion: string;
    options: string[];
    deadlineAt: Date;
    outing: PublisherPollRecord['outing'];
  };
} | { ok: false; text: string }> {
  const question = textValue(snapshot, 'question');
  if (!question) {
    return { ok: false, text: 'Poll question is missing. Start again.' };
  }
  const options = parseOptions(textValue(snapshot, 'options'));
  if (options.length < 2) {
    return { ok: false, text: 'Poll needs at least two options. Start again.' };
  }
  if (options.length > config.limits.maxPollOptions) {
    return { ok: false, text: `Poll has too many options. Maximum is ${config.limits.maxPollOptions}.` };
  }

  const deadlineAt = parseDateValue(textValue(snapshot, 'deadline'));
  if (!deadlineAt || deadlineAt <= new Date()) {
    return { ok: false, text: 'Voting deadline must be a future ISO date/time. Start again.' };
  }

  const attributedQuestion = withAttribution(question, draft.actorLabel ?? draft.actorWid, config.attribution);
  if (characterLength(attributedQuestion) > config.limits.maxQuestionLength) {
    return { ok: false, text: 'Poll question exceeds configured limits. Start again with shorter text.' };
  }

  const outingEnabled = booleanChoice(snapshot, 'outing');
  const outing = outingEnabled
    ? await parseOuting(snapshot, options, deadlineAt, config, runtime, draft.scopeId)
    : { ok: true as const, value: { enabled: false } };
  if (!outing.ok) {
    return outing;
  }

  return {
    ok: true,
    value: {
      question,
      attributedQuestion,
      options,
      deadlineAt,
      outing: outing.value
    }
  };
}

async function parseOuting(
  snapshot: FlowSessionSnapshot,
  options: string[],
  deadlineAt: Date,
  config: PublisherConfig,
  runtime: OfficialPluginCommandRuntime,
  scopeId: string
): Promise<{ ok: true; value: PublisherPollRecord['outing'] } | { ok: false; text: string }> {
  const outingDate = parseDateValue(textValue(snapshot, 'outingDate'));
  if (!outingDate || outingDate <= deadlineAt) {
    return { ok: false, text: 'Outing date/time must be after the voting deadline. Start again.' };
  }
  const location = textValue(snapshot, 'outingLocation');
  if (!location) {
    return { ok: false, text: 'Outing location is missing. Start again.' };
  }
  const attendingOptionNumber = parseAttendingOption(textValue(snapshot, 'attendingOption'), options);
  if (!attendingOptionNumber) {
    return { ok: false, text: 'Attending option was not recognized. Start again and reply with the option number.' };
  }
  return {
    ok: true,
    value: {
      enabled: true,
      dateAt: outingDate.toISOString(),
      location,
      attendingOptionNumber,
      timezone: config.defaultTimezone,
      lifecycleStatus: 'pending',
      ...(runtime.communityGroupWidForScope
        ? { communityGroupWid: await runtime.communityGroupWidForScope(scopeId) }
        : {})
    }
  };
}

function parseOptions(value: string | undefined): string[] {
  if (!value) {
    return [];
  }
  const separator = value.includes('\n')
    ? /\r?\n/
    : value.includes('|')
      ? /\|/
      : /,/;
  return unique(value.split(separator).map((option) => option.trim()).filter(Boolean));
}

function parseAttendingOption(value: string | undefined, options: string[]): number | undefined {
  const normalized = value?.trim();
  if (!normalized) {
    return undefined;
  }
  const number = Number(normalized);
  if (Number.isSafeInteger(number) && number >= 1 && number <= options.length) {
    return number;
  }
  const normalizedText = normalizeText(normalized);
  const index = options.findIndex((option) => normalizeText(option) === normalizedText);
  return index >= 0 ? index + 1 : undefined;
}

function textValue(snapshot: FlowSessionSnapshot, key: string): string | undefined {
  const value = snapshot.state.data[key];
  return typeof value === 'string' ? value.trim() || undefined : undefined;
}

function booleanChoice(snapshot: FlowSessionSnapshot, key: string): boolean {
  const value = snapshot.state.data[key];
  const first = Array.isArray(value) ? value[0] : value;
  return first === true || first === 'true';
}

function parseDateValue(value: string | undefined): Date | undefined {
  if (!value) {
    return undefined;
  }
  const date = new Date(value);
  return Number.isNaN(date.getTime()) ? undefined : date;
}

async function publisherReady(config: PublisherConfig): Promise<
  | { ok: true; announcementGroupWid: string }
  | { ok: false; text: string }
> {
  if (!config.enabled) {
    return { ok: false, text: 'Community publisher is disabled in this scope.' };
  }
  if (!config.announcementGroupWid) {
    return { ok: false, text: 'Set announcementGroupWid before publishing.' };
  }
  return { ok: true, announcementGroupWid: config.announcementGroupWid };
}

function normalizeText(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLowerCase();
}

function unique(values: string[]): string[] {
  return [...new Set(values)];
}

function characterLength(value: string): number {
  return Array.from(value).length;
}
