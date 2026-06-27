import { randomUUID } from 'node:crypto';
import type { FlowDefinition } from '../../../adminBot/flows/flowTypes';
import type { FlowSessionSnapshot } from '../../../adminBot/flows/flowEngine';
import type { TranslateFn } from '../../../platform/i18n';
import type { EventProfile, EventQuestion } from './config';

export const EVENT_PROFILE_STEP_ID = 'profile';

export interface EventFlowAnswers {
  profileId: string;
  answers: Record<string, string>;
  startsAt: Date;
}

export interface EventFlowPrefill {
  profileId?: string | undefined;
  answers: Record<string, string>;
}

export function createEventFlowDefinition(input: {
  t: TranslateFn;
  profiles: EventProfile[];
  prefill?: EventFlowPrefill | undefined;
}): FlowDefinition {
  const initialProfile = input.prefill?.profileId
    ? input.profiles.find((profile) => profile.id === input.prefill?.profileId)
    : undefined;
  const steps: FlowDefinition['steps'] = {
    [EVENT_PROFILE_STEP_ID]: {
      id: EVENT_PROFILE_STEP_ID,
      kind: 'choice',
      prompt: input.t('official.events.flow.profile'),
      options: input.profiles.map((profile) => ({ label: profile.label, value: profile.id })),
      minSelections: 1,
      maxSelections: 1,
      presentation: 'text',
      nextStepIdByValue: Object.fromEntries(input.profiles.map((profile) => [
        profile.id,
        firstQuestionStepId(profile)
      ]))
    }
  };

  for (const profile of input.profiles) {
    const prefilledKeys = initialProfile?.id === profile.id
      ? new Set(Object.keys(input.prefill?.answers ?? {}))
      : new Set<string>();
    const visibleQuestions = profile.questions.filter((question) => !prefilledKeys.has(question.key));
    for (const [index, question] of visibleQuestions.entries()) {
      const nextQuestion = visibleQuestions[index + 1];
      steps[questionStepId(profile, question)] = {
        id: questionStepId(profile, question),
        kind: 'text',
        prompt: question.type === 'datetime'
          ? `${question.prompt} (YYYY-MM-DD HH:mm or ISO date/time)`
          : question.prompt,
        nextStepId: nextQuestion ? questionStepId(profile, nextQuestion) : confirmStepId(profile)
      };
    }
    steps[confirmStepId(profile)] = {
      id: confirmStepId(profile),
      kind: 'choice',
      prompt: input.t('official.events.flow.confirm', { summary: profile.label }),
      options: [
        { label: 'Yes', value: 'yes' },
        { label: 'No', value: 'no' }
      ],
      minSelections: 1,
      maxSelections: 1,
      presentation: 'text'
    };
  }

  return {
    flowType: `official.events.create.${randomUUID()}`,
    initialStepId: initialProfile
      ? firstMissingQuestionStepId(initialProfile, input.prefill?.answers ?? {}) ?? confirmStepId(initialProfile)
      : EVENT_PROFILE_STEP_ID,
    context: 'either',
    timeoutMinutes: 30,
    completionReply: input.t('official.events.flow.complete'),
    steps
  };
}

export function eventInitialFlowData(profiles: EventProfile[], prefill: EventFlowPrefill | undefined): Record<string, unknown> {
  if (!prefill?.profileId) {
    return {};
  }
  const profile = profiles.find((candidate) => candidate.id === prefill.profileId);
  if (!profile) {
    return {};
  }
  const data: Record<string, unknown> = {
    [EVENT_PROFILE_STEP_ID]: profile.id
  };
  for (const question of profile.questions) {
    const value = prefill.answers[question.key]?.trim();
    if (value) {
      data[questionStepId(profile, question)] = value;
    }
  }
  return data;
}

export function eventConfirmPurpose(flowType: string, profile: EventProfile): string {
  return `flow.${flowType}.${confirmStepId(profile)}`;
}

export function eventFlowConfirmed(snapshot: FlowSessionSnapshot, profile: EventProfile): boolean {
  const value = snapshot.state.data[confirmStepId(profile)];
  return Array.isArray(value) ? value.includes('yes') : value === 'yes';
}

export function eventFlowSelectedProfileId(snapshot: FlowSessionSnapshot): string | undefined {
  const value = snapshot.state.data[EVENT_PROFILE_STEP_ID];
  if (Array.isArray(value)) {
    return typeof value[0] === 'string' ? value[0] : undefined;
  }
  return typeof value === 'string' ? value : undefined;
}

export function eventFlowAnswers(
  snapshot: FlowSessionSnapshot,
  profile: EventProfile,
  timezone: string
): EventFlowAnswers | undefined {
  const answers: Record<string, string> = {};
  let startsAt: Date | undefined;
  for (const question of profile.questions) {
    const raw = snapshot.state.data[questionStepId(profile, question)];
    const value = typeof raw === 'string' ? raw.trim() : '';
    if (question.required && !value) {
      return undefined;
    }
    if (value) {
      answers[question.key] = value;
    }
    if (question.key === profile.startsAtQuestionKey) {
      startsAt = parseEventDateTime(value, timezone);
      if (!startsAt) {
        return undefined;
      }
      answers[question.key] = startsAt.toISOString();
    }
  }
  if (!startsAt) {
    return undefined;
  }
  return {
    profileId: profile.id,
    answers,
    startsAt
  };
}

export function renderEventTemplate(input: {
  template: string;
  profile: EventProfile;
  answers: Record<string, string>;
  startsAt: Date;
  timezone: string;
  creatorDisplayName: string;
}): string {
  const dateTokens = dateTemplateTokens(input.startsAt, input.timezone);
  const tokens: Record<string, string> = {
    ...input.answers,
    ...dateTokens,
    profileId: input.profile.id,
    profileLabel: input.profile.label,
    creatorDisplayName: input.creatorDisplayName
  };
  return input.template.replace(/\{([A-Za-z][A-Za-z0-9_-]*)\}/g, (_match, key: string) => tokens[key] ?? '');
}

export function selectedOptionLabels(profile: EventProfile): string[] {
  return profile.poll.options.map((option) => option.label);
}

export function attendeeOptionIds(profile: EventProfile): string[] {
  return profile.poll.options.filter((option) => option.countsAsAttendee).map((option) => option.id);
}

export function calendarLocation(profile: EventProfile, answers: Record<string, string>): string | undefined {
  const key = profile.calendar.locationQuestionKey;
  return key ? answers[key] : undefined;
}

export function calendarDescription(profile: EventProfile, answers: Record<string, string>, startsAt: Date, timezone: string): string | undefined {
  const template = profile.calendar.descriptionTemplate;
  return template
    ? renderEventTemplate({ template, profile, answers, startsAt, timezone, creatorDisplayName: '' }).trim()
    : undefined;
}

function firstQuestionStepId(profile: EventProfile): string {
  return questionStepId(profile, profile.questions[0]!);
}

function firstMissingQuestionStepId(profile: EventProfile, answers: Record<string, string>): string | undefined {
  const question = profile.questions.find((candidate) => !answers[candidate.key]?.trim());
  return question ? questionStepId(profile, question) : undefined;
}

function questionStepId(profile: EventProfile, question: EventQuestion): string {
  return `q-${profile.id}-${question.key}`;
}

function confirmStepId(profile: EventProfile): string {
  return `confirm-${profile.id}`;
}

export function parseEventDateTime(input: string, timezone: string): Date | undefined {
  const trimmed = input.trim();
  if (!trimmed) {
    return undefined;
  }
  if (/[zZ]$|[+-]\d{2}:?\d{2}$/.test(trimmed)) {
    return validDate(new Date(trimmed));
  }
  const match = trimmed.match(/^(\d{4})-(\d{2})-(\d{2})[ T](\d{2}):(\d{2})$/);
  if (!match) {
    return validDate(new Date(trimmed));
  }
  const [, year, month, day, hour, minute] = match;
  return zonedDateTimeToUtc({
    year: Number(year),
    month: Number(month),
    day: Number(day),
    hour: Number(hour),
    minute: Number(minute),
    timezone
  });
}

function zonedDateTimeToUtc(input: {
  year: number;
  month: number;
  day: number;
  hour: number;
  minute: number;
  timezone: string;
}): Date | undefined {
  if (
    !Number.isSafeInteger(input.year) ||
    input.month < 1 || input.month > 12 ||
    input.day < 1 || input.day > 31 ||
    input.hour < 0 || input.hour > 23 ||
    input.minute < 0 || input.minute > 59
  ) {
    return undefined;
  }
  let utcMs = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0);
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const offset = timeZoneOffsetMs(new Date(utcMs), input.timezone);
    if (offset === undefined) {
      return undefined;
    }
    utcMs = Date.UTC(input.year, input.month - 1, input.day, input.hour, input.minute, 0, 0) - offset;
  }
  return validDate(new Date(utcMs));
}

function timeZoneOffsetMs(date: Date, timezone: string): number | undefined {
  try {
    const parts = new Intl.DateTimeFormat('en-US', {
      timeZone: timezone,
      hour12: false,
      year: 'numeric',
      month: '2-digit',
      day: '2-digit',
      hour: '2-digit',
      minute: '2-digit',
      second: '2-digit'
    }).formatToParts(date);
    const value = (type: string) => parts.find((part) => part.type === type)?.value;
    const asUtc = Date.UTC(
      Number(value('year')),
      Number(value('month')) - 1,
      Number(value('day')),
      Number(value('hour')),
      Number(value('minute')),
      Number(value('second'))
    );
    return asUtc - date.getTime();
  } catch {
    return undefined;
  }
}

function validDate(date: Date): Date | undefined {
  return Number.isFinite(date.getTime()) ? date : undefined;
}

function dateTemplateTokens(date: Date, timezone: string): Record<string, string> {
  const parts = new Intl.DateTimeFormat('en-US', {
    timeZone: timezone,
    weekday: 'long',
    year: '2-digit',
    month: '2-digit',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit',
    hour12: false
  }).formatToParts(date);
  const value = (type: string) => parts.find((part) => part.type === type)?.value ?? '';
  const yyyy = new Intl.DateTimeFormat('en-US', { timeZone: timezone, year: 'numeric' }).format(date);
  return {
    weekday: value('weekday'),
    dd: value('day'),
    mm: value('month'),
    yy: value('year'),
    yyyy,
    hour: value('hour'),
    minute: value('minute')
  };
}
