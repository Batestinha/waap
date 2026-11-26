import { renderConditionalTemplate as renderEventTemplateText } from '../../../../../../packages/plugin-sdk/src/templates';
import { dateSpanTemplateValues, formatTemplateDate as formatEventTemplateDate } from '../../../../../../packages/plugin-sdk/src/date-template';

interface PreviewProfile {
  id: string;
  label: string;
  startsAtDateQuestionKey: string;
  startsAtTimeQuestionKey: string;
  questions: ReadonlyArray<{
    key: string;
    prompt: string;
    type: string;
    required: boolean;
    choices?: ReadonlyArray<{ label: string }> | undefined;
  }>;
  calendar: { calendarId?: string | undefined };
  group: { titleTemplate: string };
}

interface PreviewCalendar { id: string; label: string }

export function eventTemplatePreviewValues(
  profile: PreviewProfile,
  multiDay = false,
  locale = 'en',
  calendar?: PreviewCalendar
): Record<string, string> {
  const timezone = 'Europe/Lisbon';
  const startsAt = new Date(multiDay ? '2026-07-17T23:00:00Z' : '2026-07-18T18:30:00Z');
  const endsAt = new Date(multiDay ? '2026-07-20T22:30:00Z' : '2026-07-18T22:30:00Z');
  const dates = dateSpanTemplateValues({ startsAt, endsAt, timezone, locale, multiDay, spanKind: multiDay ? 'multi_day' : 'day_trip' });
  const calendarId = calendar?.id || profile.calendar.calendarId || 'events';
  return {
    profileId: profile.id || 'event',
    profileLabel: profile.label || 'Event',
    creatorDisplayName: 'Operator',
    eventId: 'evt-1234abcd',
    groupDisplayName: profile.group.titleTemplate || 'Event group',
    groupJoinUrl: 'https://chat.whatsapp.com/example',
    subgroupChatId: 'event-group@g.us',
    calendarId,
    calendarDisplayName: calendar?.label || calendarId,
    calendarPageUrl: 'https://calendar.example/calendar',
    calendarSubscriptionUrl: 'https://calendar.example/events.ics?token=example',
    weatherDate: '2026-07-18',
    weatherLocation: 'Lisbon',
    weatherSummary: 'High: 28 °C, Low: 18 °C, Precipitation: 0 mm, Wind speed: 14 km/h',
    temperatureMax: '28 °C', temperatureMin: '18 °C', precipitation: '0 mm',
    precipitationProbability: '10 %', windSpeed: '14 km/h', windGust: '22 km/h',
    windDirection: '315 °', weatherCode: '1',
    ...Object.fromEntries(profile.questions.map((question) => [
      question.key,
      multiDay && question.key === profile.startsAtTimeQuestionKey ? ''
        : question.type === 'date' ? question.key === profile.startsAtDateQuestionKey
          ? formatEventTemplateDate(startsAt, timezone, locale) : '2026-07-18'
        : question.type === 'time' ? '19:30'
        : question.type === 'choice' ? question.choices?.[0]?.label || 'Choice'
        : 'Sample answer'
    ])),
    ...dates
  };
}

export function eventTemplatePreviewScenario(
  profile: PreviewProfile,
  conditions: Readonly<Record<string, boolean>>,
  locale = 'en',
  calendar?: PreviewCalendar
): { values: Record<string, string>; unavailableTokens: string[] } {
  const multiDay = conditions.isMultiDay === true;
  return {
    values: eventTemplatePreviewValues(profile, multiDay, locale, calendar),
    unavailableTokens: multiDay ? [profile.startsAtTimeQuestionKey] : []
  };
}

export function renderEventsTemplatePreview(template: string, profile: PreviewProfile, locale = 'en', calendar?: PreviewCalendar): string {
  if (!template.trim()) return 'No preview';
  try {
    const render = (multiDay: boolean) => {
      const samples = eventTemplatePreviewValues(profile, multiDay, locale, calendar);
      const withOptionalAnswers = renderEventTemplateText(template, samples);
      for (const question of profile.questions) {
        if (!question.required) delete samples[question.key];
      }
      const withoutOptionalAnswers = renderEventTemplateText(template, samples);
      return withOptionalAnswers === withoutOptionalAnswers ? withOptionalAnswers
        : `With optional answers: ${withOptionalAnswers} · Without optional answers: ${withoutOptionalAnswers}`;
    };
    const dayTrip = render(false);
    const multiDay = render(true);
    return dayTrip === multiDay ? dayTrip : `Day trip: ${dayTrip} · More than one day: ${multiDay}`;
  } catch (error) {
    return `Template error: ${error instanceof Error ? error.message : String(error)}`;
  }
}
