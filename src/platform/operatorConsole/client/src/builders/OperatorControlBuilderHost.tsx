import { CourierManualSend } from './CourierManualSend';
import { ConfiguredTextContext, configuredTextTarget, ConfiguredTextOwnerContext, ConfiguredTextPath, resolveSourceTextTree, type TextPath } from '../components/ConfiguredTextContext';
import { ConfiguredTextSlot } from '../components/ConfiguredTextEditors';
import { Link } from 'react-router-dom';
import { ConfiguredMessagesBuilder, type TextEditorCapabilities } from './ConfiguredMessagesBuilder';
import { MessageCatalogBuilder } from './MessageCatalogBuilder';
import { preserveLocalizedTextTree, resolveLocalizedTextTree } from '../../../../../../packages/plugin-sdk/src/configuration';
import { validateValueTemplate, renderValueTemplate, previewTemplateFragment, type TemplateConditionVariable, type TemplateMentionCapabilities } from '../../../../../../packages/plugin-sdk/src/templates';
import { TemplateMentionScopeContext, TemplateBuilderCapabilitiesContext } from '../components/TemplateMentionEditor';
import type { CSSProperties, ReactElement, ReactNode } from 'react';
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState } from 'react';
import { closestCenter, DndContext, KeyboardSensor, PointerSensor, useSensor, useSensors, type DragEndEvent } from '@dnd-kit/core';
import { restrictToVerticalAxis } from '@dnd-kit/modifiers';
import { arrayMove, SortableContext, sortableKeyboardCoordinates, useSortable, verticalListSortingStrategy } from '@dnd-kit/sortable';
import { CSS } from '@dnd-kit/utilities';
import { Alert, App, Button, Card, Checkbox, DatePicker, Descriptions, Drawer, Empty, Input, InputNumber, Radio, Select, Space, Statistic, Switch, Tag, Tooltip, Typography } from 'antd';
import { Copy, ExternalLink, Eye, EyeOff, GripVertical, History, Play, Plus, RefreshCw, Search, Settings, ShieldAlert, Trash2, Upload } from 'lucide-react';
import { AssistantPersonalityPanel } from './AssistantPersonalityPanel';
import { AssistantAccountsPanel } from './AssistantAccountsPanel';
import { UpdateEditionsPanel } from './UpdateEditionsPanel';
import { StickerGalleryPanel } from './StickerGalleryPanel';
import { useOptionalPageData } from '../app/hooks';
import { ApiError, api, errorMessage, runOperatorAction, withQueryParams } from '../api/client';
import { createLatestAsyncQueue, createStructuralMutationBarrier } from '../app/latestAsyncQueue';
import { useOperatorDraftActivity } from '../app/editActivity';
import { AsyncBoundary } from '../components/AsyncState';
import { permissionAccessRows } from './permissionAccessState';
import { BuilderItemCard, BuilderItemList, BuilderSection, BuilderTokenTemplateInput, GuidedBuilder, type BuilderTemplateVariable } from '../components/GuidedBuilder';
import { SchemaForm, StringListInput, type StringListInputOption } from '../components/SchemaForm';
import { StatusTag } from '../components/StatusTag';
import { WorkflowProgramBuilder, type WorkflowBuilderAction } from './WorkflowProgramBuilder';
import type { WorkflowProgram } from '../../../../workflows/contracts';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, numberValue, rowKey, stringValue, type JsonRecord } from '../components/value';
import type { ControlValueResponse } from '../types';
import {
  operatorControlBuilder,
  registerOperatorControlBuilder,
  type OperatorControlBuilderProps,
  type OperatorControlBuilderSaveOptions
} from './operatorControlBuilderRegistry';
import {
  DEFAULT_OFFICIAL_EVENTS_SORT_ORDER,
  DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY,
  OFFICIAL_EVENT_STATUS_FILTERS,
  OFFICIAL_EVENT_STATUS_LABELS,
  officialEventStatusCounts,
  officialEventStatusesSelected,
  officialEventTerminationDeletionWarning,
  officialEventsVisibleList,
  type OfficialEventStatusVisibility,
  type OfficialEventsSortOrder
} from './officialEventsListState';
import {
  ConditionalTextConfigurationError as EventConditionalTextConfigurationError,
  renderCheckedConditionalText as renderEventConditionalText,
  renderConditionalTemplate as renderEventTemplateText,
  validateConditionalTemplateIfActive as validateEventConditionalText,
  validateConditionalTemplate as validateEventTemplateText
} from '../../../../../../packages/plugin-sdk/src/templates';
import { eventTemplatePreviewScenario, eventTemplatePreviewValues, renderEventsTemplatePreview } from './eventsTemplatePreview';
import {
  DATE_SPAN_CONDITION_VARIABLES as EVENT_SPAN_CONDITION_VARIABLES,
  DATE_SPAN_TEMPLATE_TOKENS as EVENT_SPAN_TEMPLATE_TOKENS,
  DATE_SPAN_TEMPLATE_VARIABLES as EVENT_SPAN_TEMPLATE_VARIABLES
} from '../../../../../../packages/plugin-sdk/src/date-template';

const EVENT_CREATE_PERMISSION_PREFIX = 'events.create.';
const EventTemplateLocaleContext = createContext('en');
const ASSISTANT_ALLOWED_PERMISSION = 'assistant.allowed';
const PIWIGO_UPLOAD_PERMISSION = 'piwigo-gallery.upload';
const SEND_GROUP_HISTORY_DISPLAY_TEMPLATE_VARIABLES = [
  { token: 'groupDisplayName', label: 'Group display name', sampleValue: 'Walking Club' }
];
const SEND_GROUP_HISTORY_CONDITION_VARIABLES = [
  { token: 'hasGroupDisplayName', label: 'Readable group name', sampleValue: 'true' }
];
const SEND_GROUP_HISTORY_FORMAT_OPTIONS: StringListInputOption[] = [
  { value: 'pdf', label: 'PDF' },
  { value: 'html', label: 'HTML' },
  { value: 'txt', label: 'TXT' },
  { value: 'json', label: 'JSON' }
];
const SEND_GROUP_HISTORY_FORMAT_VALUES = new Set(SEND_GROUP_HISTORY_FORMAT_OPTIONS.map((option) => option.value));
const EVENTS_PROFILE_TEMPLATE_TOKENS = [
  { token: 'profileId', label: 'Profile ID' },
  { token: 'profileLabel', label: 'Profile label' },
  { token: 'creatorDisplayName', label: 'Creator display name' }
];
const EVENTS_DATE_TEMPLATE_TOKENS = [
  { token: 'weekday', label: 'Weekday' },
  { token: 'dd', label: 'Day' },
  { token: 'mm', label: 'Month' },
  { token: 'yy', label: '2-digit year' },
  { token: 'yyyy', label: 'Year' },
  { token: 'hour', label: 'Hour' },
  { token: 'minute', label: 'Minute' }
];
type EventTerminationCalendarDisposition = 'cancelled' | 'hidden';
const EVENTS_GROUP_HINT_TEMPLATE_TOKENS = [
  { token: 'eventId', label: 'Event ID' },
  { token: 'groupDisplayName', label: 'Group display name' },
  { token: 'groupJoinUrl', label: 'Group join URL' },
  { token: 'subgroupChatId', label: 'Subgroup chat ID' }
];
const EVENTS_EDIT_ANNOUNCEMENT_TEMPLATE_TOKENS = [
  { token: 'eventId', label: 'Event ID' },
  { token: 'groupDisplayName', label: 'Updated event group name' },
  { token: 'previousGroupDisplayName', label: 'Previous event group name' },
  { token: 'subgroupChatId', label: 'Subgroup chat ID' },
  { token: 'editorDisplayName', label: 'Editor display name' }
];
const EVENTS_CALENDAR_HINT_TEMPLATE_TOKENS = [
  ...EVENTS_GROUP_HINT_TEMPLATE_TOKENS,
  { token: 'calendarId', label: 'Calendar ID' },
  { token: 'calendarDisplayName', label: 'Calendar display name' },
  { token: 'calendarSubscriptionUrl', label: 'Calendar subscription URL' }
];
const EVENTS_WEATHER_TEMPLATE_TOKENS = [
  { token: 'eventId', label: 'Event ID' },
  { token: 'groupDisplayName', label: 'Group display name' },
  { token: 'subgroupChatId', label: 'Subgroup chat ID' },
  { token: 'weatherDate', label: 'Weather date' },
  { token: 'weatherLocation', label: 'Weather location' },
  { token: 'weatherSummary', label: 'Weather summary' },
  { token: 'temperatureMax', label: 'High temperature' },
  { token: 'temperatureMin', label: 'Low temperature' },
  { token: 'precipitation', label: 'Precipitation' },
  { token: 'precipitationProbability', label: 'Precipitation chance' },
  { token: 'windSpeed', label: 'Wind speed' },
  { token: 'windGust', label: 'Wind gust' },
  { token: 'windDirection', label: 'Wind direction' },
  { token: 'weatherCode', label: 'Weather code' }
];
const DEFAULT_EVENTS_CALENDAR_HINT_TEMPLATE = 'Event created by {creatorDisplayName}. Subscribe to {calendarDisplayName} by tapping this link: {calendarSubscriptionUrl}';
const DEFAULT_EVENTS_WEATHER_TEMPLATE = 'Weather for {groupDisplayName} on {weatherDate}: {weatherSummary}';

type EventQuestionType = 'text' | 'date' | 'time' | 'choice';

interface EventsQuestionChoiceDraft {
  id: string;
  label: string;
}

interface EventsQuestionDraft {
  draftId: string;
  key: string;
  prompt: string;
  type: EventQuestionType;
  required: boolean;
  choices: EventsQuestionChoiceDraft[];
}

interface EventsResponseClassDraft {
  draftId: string;
  id: string;
  label: string;
  includeInEventGroup: boolean;
  includeInAttendanceCount: boolean;
}

interface EventsOptionDraft {
  draftId: string;
  id: string;
  label: string;
  responseClassId: string;
}

interface EventsProfileDraft {
  id: string;
  label: string;
  permissionSuffix: string;
  allowScopeMemberCreation: boolean;
  announcementGroupWid: string;
  optionalPromptSuffix: string;
  startsAtDateQuestionKey: string;
  startsAtTimeQuestionKey: string;
  startTimeAgreement: {
    enabled: boolean;
    voterDisclosure: 'named' | 'hidden';
    bandVotingWindowMinutes: number;
    exactTimeVotingWindowMinutes: number;
    candidateTimes: {
      morning: string[];
      afternoon: string[];
      evening: string[];
    };
  };
  location: {
    source: 'question' | 'fixed';
    questionKey: string;
    label: string;
    latitude: number | null;
    longitude: number | null;
    timezone: string;
  };
  questions: EventsQuestionDraft[];
  poll: {
    titleTemplate: string;
    responseClasses: EventsResponseClassDraft[];
    options: EventsOptionDraft[];
    allowMultipleAnswers: boolean;
    closeOffsetHoursBeforeStart: number;
  };
  group: {
    titleTemplate: string;
    cleanupOffsetHoursAfterEnd: number;
  };
  eventGroupHint: {
    template: string;
    sendForUnplannedEvents: boolean;
    sendForPlannedEvents: boolean;
    sendForAdoptedEvents: boolean;
  };
  eventEditAnnouncement: {
    enabled: boolean;
    template: string;
  };
  calendar: {
    calendarId: string;
    durationMinutes: number;
    titleTemplate: string;
    descriptionTemplate: string;
    hint: {
      enabled: boolean;
      template: string;
    };
  };
  weather: {
    enabled: boolean;
    sendOnPollClose: boolean;
    sendDaily: boolean;
    sendAtLocalTime: string;
    template: string;
  };
}

interface EventCalendarDraft {
  id: string;
  label: string;
  enabled: boolean;
  directory: string;
  subscriptionToken: string;
  publication: {
    enabled: boolean;
    endpointUrl: string;
    secretFieldName: string;
    feedId: string;
    label: string;
    calendarUrl: string;
  };
}

interface EventsProfileSaveRequest {
  draft: EventsProfileDraft;
  successMessage: string;
}

interface EventCalendarSaveRequest {
  calendars: EventCalendarDraft[];
  successMessage: string;
}

type PollPresetFieldMode = 'ask' | 'suggest' | 'fixed';
type PollPresetPurpose = 'decide' | 'measure' | 'count';

interface PollCreationPresetDraft {
  outcome?: { program: WorkflowProgram } | undefined;
  id: string;
  label: string;
  enabled: boolean;
  isDefault: boolean;
  purpose: { mode: PollPresetFieldMode; value: PollPresetPurpose };
  decideRule: {
    mode: PollPresetFieldMode;
    kind: 'plurality' | 'single_non_transferable' | 'approval' | 'multiwinner_approval' | 'approve_reject';
    seats: number;
    minimumApprovalBasisPoints: number;
  };
  measureRule: {
    mode: PollPresetFieldMode;
    kind: 'distribution_single' | 'distribution_multiple' | 'ordered_scale';
  };
  countUnit: { mode: PollPresetFieldMode; value: string };
  closing: {
    mode: PollPresetFieldMode;
    kind: 'duration' | 'after_first_non_creator_response' | 'manual';
    durationMinutes: number;
    activationTimeoutMinutes: number;
  };
  quorum: {
    mode: PollPresetFieldMode;
    kind: 'none' | 'absolute' | 'percentage';
    minimumResponses: number;
    minimumTurnoutBasisPoints: number;
  };
  tiePolicy: {
    mode: PollPresetFieldMode;
    kind: 'no_decision' | 'authorized_choice' | 'status_quo' | 'random_draw';
  };
  ballotDelivery: { mode: PollPresetFieldMode; value: 'group' | 'private' };
  voterDisclosure: { mode: PollPresetFieldMode; value: 'named' | 'hidden' };
}

interface PollPresetSaveRequest {
  presets: PollCreationPresetDraft[];
  successMessage: string;
}

registerOperatorControlBuilder('official.community-events.messages.v1', props => <OfficialEventsMessagesBuilder {...props} />);
registerOperatorControlBuilder('generic.operation-permissions.v1', props => <PluginOperationPermissions {...props} />);
registerOperatorControlBuilder('generic.message-catalog.v1', props => <MessageCatalogBuilder {...props} />);

function OfficialEventsMessagesBuilder(props: OperatorControlBuilderProps): ReactElement {
  // The plugin's existing options operation resolves the selected community's
  // language using the same account and language packs as the bot.
  const profileControl = props.controls.find(control => control.descriptor.ui.builderId === 'official.community-events.event-profiles.v1');
  const optionsPath = profileControl?.descriptor.ui.builderEndpoints?.options
    ? withQueryParams(builderEndpoint(profileControl, 'options', { scopeId: stringValue(props.context.scopeId) }), {
      runtimeBindingId: stringValue(props.context.runtimeBindingId)
    }) : null;
  const options = useOptionalPageData<JsonRecord>(optionsPath, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={options}>{data => <ConfiguredMessagesBuilder {...props}
    communityLocale={stringValue(data.locale, 'en')} textCapabilities={(profile, path) => eventTextEditorCapabilities(profile, path, profileControl?.descriptor.ui.templateVariables ?? [])} />}</AsyncBoundary>;
}

function eventTextEditorCapabilities(raw: JsonRecord | undefined, path: Array<string | number>, linkVariables: BuilderTemplateVariable[]): TextEditorCapabilities {
  if (path[0] === 'subgroupSuggestionConversion') return { variables: [{ token: 'creatorDisplayName', label: 'Suggestion creator', sampleValue: 'Ana' }],
    dialect: 'conditional-values-v2', mentions: { ...EVENT_BODY_MENTIONS, all: false }, activation: 'when-used', maxLength: 1000 };
  if (!raw || path[2] === 'label' || path.includes('responseClasses')) return { variables: [], dialect: 'token-substitution-v1' };
  const profile = eventProfileDraftFromRecord(asRecord(resolveLocalizedTextTree(raw, 'en')));
  const part = path[2];
  let variables = eventsTemplateVariables(profile);
  let mentions: TemplateMentionCapabilities | undefined;
  let activation: 'always' | 'when-used' = 'always';
  if (part === 'questions') {
    variables = eventQuestionTemplateVariables(profile.questions.slice(0, Number(path[3])));
    activation = 'when-used';
    if (path[4] === 'prompt' && profile.questions[Number(path[3])]?.type !== 'choice') mentions = EVENT_BODY_MENTIONS;
  } else if (part === 'optionalPromptSuffix') {
    variables = eventOptionalPromptTemplateVariables(profile.questions); activation = 'when-used';
    if (!profile.questions.some(question => question.type === 'choice' && !question.required)) mentions = EVENT_BODY_MENTIONS;
  } else if (part === 'eventGroupHint') { variables.push(...EVENTS_GROUP_HINT_TEMPLATE_TOKENS, ...linkVariables); mentions = EVENT_BODY_MENTIONS; }
  else if (part === 'eventEditAnnouncement') { variables.push(...EVENTS_EDIT_ANNOUNCEMENT_TEMPLATE_TOKENS, ...linkVariables); mentions = EVENT_BODY_MENTIONS; }
  else if (part === 'weather') { variables.push(...EVENTS_WEATHER_TEMPLATE_TOKENS); mentions = EVENT_BODY_MENTIONS; }
  else if (part === 'calendar' && path[3] === 'hint') { variables.push(...EVENTS_CALENDAR_HINT_TEMPLATE_TOKENS, ...linkVariables); mentions = EVENT_BODY_MENTIONS; }
  else if (part === 'poll' && path[3] === 'options') activation = 'when-used';
  return { variables: typedEventFields(variables), dialect: 'conditional-values-v2', mentions, activation };
}

registerOperatorControlBuilder('official.community-events.calendars.v1', props => <OfficialEventsCalendarBuilder {...props} />);

registerOperatorControlBuilder('official.community-events.event-profiles.v1', props => <EventsProfileSettings {...props} />);

function EventsProfileSettings(props: OperatorControlBuilderProps) {
  const config = useMemo(() => asRecord(resolveSourceTextTree(props.config)), [props.config]);
  return <OfficialEventsProfileBuilder control={props.control} config={config}
    scopeId={builderContextValue(props.context, 'scopeId')} runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey} onAuthLost={props.onAuthLost}
    onSaved={(next, message, options) => props.onConfigSaved(asRecord(preserveLocalizedTextTree(next, props.config)), message, options)} />;
}

registerOperatorControlBuilder('official.poll-assistant.creation-presets.v1', (props) => (
  <PollAssistantCreationPresetsBuilder {...props} />
));

registerOperatorControlBuilder('official.poll-assistant.working-hours.v1', (props) => (
  <PollAssistantWorkingHoursBuilder {...props} />
));

registerOperatorControlBuilder('official.community-events.adoption.v1', (props) => (
  <OfficialEventsAdoptionPanel
    control={props.control}
    config={props.config}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onAuthLost={props.onAuthLost}
    onChanged={props.onChanged}
  />
));

registerOperatorControlBuilder('official.community-events.events.v1', (props) => (
  <OfficialEventsCardsPanel
    control={props.control}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onAuthLost={props.onAuthLost}
    onChanged={props.onChanged}
  />
));

registerOperatorControlBuilder('official.send-group-history.prepare-history.v1', (props) => (
  <SendGroupHistoryPreparePanel
    control={props.control}
    config={props.config}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onAuthLost={props.onAuthLost}
    onChanged={props.onChanged}
    onConfigSaved={props.onConfigSaved}
  />
));

registerOperatorControlBuilder('official.onboarding.editions.v1', props => <UpdateEditionsPanel {...props} />);

registerOperatorControlBuilder('official.sticker-thief.gallery.v1', (props) => (
  <StickerGalleryPanel
    config={props.config}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onConfigSaved={props.onConfigSaved}
  />
));

registerOperatorControlBuilder('official.nl-assistant.personality.v1', props => <AssistantPersonalityPanel {...props} />);

registerOperatorControlBuilder('official.nl-assistant.accounts.v1', (props) => (
  <AssistantAccountsPanel
    context={props.context}
    control={props.control}
    controls={props.controls}
    onChanged={props.onChanged}
  />
));

registerOperatorControlBuilder('official.nl-assistant.access.v1', (props) => (
  <NlAssistantAccessPanel
    config={props.config}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onAuthLost={props.onAuthLost}
    onChanged={props.onChanged}
    onConfigSaved={props.onConfigSaved}
  />
));

registerOperatorControlBuilder('official.piwigo-gallery.access.v1', (props) => (
  <PiwigoGalleryAccessPanel
    config={props.config}
    scopeId={builderContextValue(props.context, 'scopeId')}
    runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
    refreshKey={props.refreshKey}
    onAuthLost={props.onAuthLost}
    onChanged={props.onChanged}
    onConfigSaved={props.onConfigSaved}
  />
));

export function OperatorControlBuilderHost(props: {
  context: JsonRecord;
  config: JsonRecord;
  controls: ControlValueResponse[];
  builderControls: ControlValueResponse[];
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement | null {
  const rendered = uniqueBuilderControls(props.builderControls)
    .map((control) => {
      const builderId = control.descriptor.ui.builderId;
      const Builder = builderId ? operatorControlBuilder(builderId) : undefined;
      if (!builderId) return null;
      if (!Builder) return <Alert key={control.descriptor.id} type="error" message={"This editor requires a compatible platform version."} description={control.descriptor.label} />;
      return (
        <TemplateBuilderCapabilitiesContext.Provider key={operatorControlBuilderKey(builderId, props.context)} value={{
          dialect: control.descriptor.ui.builderTemplateDialect, mentions: control.descriptor.ui.builderTemplateMentions
        }}><ConfiguredTextOwnerContext.Provider value={control.descriptor.id}><Builder
          context={props.context}
          config={props.config}
          controls={props.controls}
          control={control}
          refreshKey={props.refreshKey}
          onAuthLost={props.onAuthLost}
          onChanged={props.onChanged}
          onConfigSaved={props.onConfigSaved}
        /></ConfiguredTextOwnerContext.Provider></TemplateBuilderCapabilitiesContext.Provider>
      );
    })
    .filter((element): element is ReactElement => Boolean(element));
  return rendered.length ? <TemplateMentionScopeContext.Provider value={{
    runtimeBindingId: builderContextValue(props.context, 'runtimeBindingId'), scopeId: builderContextValue(props.context, 'scopeId'),
    pluginId: builderContextValue(props.context, 'pluginId')
  }}>{rendered}</TemplateMentionScopeContext.Provider> : null;
}

export function builderControlsFor(controls: ControlValueResponse[]): ControlValueResponse[] {
  return controls.filter((control) => Boolean(control.descriptor.ui.builderId) && !builderRendersInline(control));
}

export function inlineBuilderControlsFor(controls: ControlValueResponse[]): ControlValueResponse[] {
  return controls.filter(builderRendersInline);
}

function builderRendersInline(control: ControlValueResponse): boolean {
  return Boolean(control.descriptor.ui.builderId && control.descriptor.ui.widget !== 'builder' && !control.descriptor.ui.hideWhenBuilderMounted);
}

function uniqueBuilderControls(controls: ControlValueResponse[]): ControlValueResponse[] {
  const seen = new Set<string>();
  const result: ControlValueResponse[] = [];
  for (const control of controls) {
    const builderId = control.descriptor.ui.builderId;
    if (!builderId || seen.has(builderId)) {
      continue;
    }
    seen.add(builderId);
    result.push(control);
  }
  return result;
}

function builderContextValue(context: JsonRecord, key: string): string {
  return stringValue(context[key]);
}

interface PollWorkingHoursWindowDraft {
  days: number[];
  start: string;
  end: string;
}

interface PollWorkingHoursDraft {
  windows: PollWorkingHoursWindowDraft[];
}

const POLL_WEEKDAY_OPTIONS = [
  { label: 'Sun', value: 0 },
  { label: 'Mon', value: 1 },
  { label: 'Tue', value: 2 },
  { label: 'Wed', value: 3 },
  { label: 'Thu', value: 4 },
  { label: 'Fri', value: 5 },
  { label: 'Sat', value: 6 }
];

function PollAssistantWorkingHoursBuilder(
  props: OperatorControlBuilderProps
): ReactElement {
  const { message } = App.useApp();
  const initial = useMemo(() => pollWorkingHoursDraft(props.config), []); // eslint-disable-line react-hooks/exhaustive-deps
  const [draft, setDraft] = useState(initial);
  const draftRef = useRef(draft);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const baseline = useRef(JSON.stringify(initial));
  const dirty = JSON.stringify(draft) !== baseline.current;
  useEffect(() => { draftRef.current = draft; }, [draft]);
  useOperatorDraftActivity({ dirty, saving });

  const save = useCallback(async (next: PollWorkingHoursDraft, successMessage = '') => {
    try {
      validatePollWorkingHours(next);
      const serialized = JSON.stringify(next);
      if (serialized === baseline.current) return;
      setSaving(true);
      const currentSchedule = asRecord(props.config.automationWorkingHours);
      await props.onConfigSaved(
        {
          ...props.config,
          automationWorkingHours: { ...currentSchedule, windows: next.windows }
        },
        successMessage,
        { reloadControls: false, changedConfigPaths: ['automationWorkingHours.windows'] }
      );
      baseline.current = serialized;
      setSaveError('');
    } catch (error) {
      const detail = errorMessage(error);
      setSaveError(detail);
      if (successMessage) message.error(detail);
    } finally {
      setSaving(false);
    }
  }, [message, props]);

  const update = (
    updater: (current: PollWorkingHoursDraft) => PollWorkingHoursDraft,
    commit = true
  ) => {
    const next = updater(draftRef.current);
    draftRef.current = next;
    setDraft(next);
    if (commit) void save(next);
  };

  return (
    <Card title="Automation working-hours windows">
      <Space direction="vertical" size="middle" style={{ width: '100%' }}>
        <Typography.Text type="secondary">
          Automated polls publish and arm first-response deadlines only inside these local-time windows. An end time earlier than its start continues into the following day.
        </Typography.Text>
        {saveError ? <Alert type="error" showIcon message="Working hours were not saved" description={saveError} /> : null}
        {saving ? <Typography.Text type="secondary">Saving…</Typography.Text> : null}
        <BuilderItemList>
          {draft.windows.map((window, index) => (
            <BuilderItemCard key={index}>
              <Space direction="vertical" style={{ width: '100%' }}>
                <BuilderSection
                  title={`Window ${index + 1}`}
                  description={window.start > window.end ? 'Continues into the following day' : 'Same-day window'}
                  extra={(
                    <Button
                      danger
                      type="text"
                      icon={<Trash2 size={15} />}
                      aria-label={`Delete working-hours window ${index + 1}`}
                      disabled={draft.windows.length === 1}
                      onClick={() => update((current) => ({
                        ...current,
                        windows: current.windows.filter((_candidate, candidateIndex) => candidateIndex !== index)
                      }), true)}
                    />
                  )}
                >
                  <Typography.Text type="secondary">
                    Select each local weekday on which this window opens.
                  </Typography.Text>
                </BuilderSection>
                <Checkbox.Group
                  options={POLL_WEEKDAY_OPTIONS}
                  value={window.days}
                  onChange={(days) => update((current) => ({
                    ...current,
                    windows: current.windows.map((candidate, candidateIndex) => candidateIndex === index
                      ? { ...candidate, days: days.map(Number).sort((left, right) => left - right) }
                      : candidate)
                  }))}
                />
                <div className="builder-grid-two">
                  <label>
                    <span>Opens</span>
                    <Input
                      type="time"
                      value={window.start}
                      onChange={(event) => update((current) => ({
                        ...current,
                        windows: current.windows.map((candidate, candidateIndex) => candidateIndex === index
                          ? { ...candidate, start: event.target.value }
                          : candidate)
                      }), false)}
                      onBlur={() => void save(draftRef.current)}
                    />
                  </label>
                  <label>
                    <span>Closes</span>
                    <Input
                      type="time"
                      value={window.end}
                      onChange={(event) => update((current) => ({
                        ...current,
                        windows: current.windows.map((candidate, candidateIndex) => candidateIndex === index
                          ? { ...candidate, end: event.target.value }
                          : candidate)
                      }), false)}
                      onBlur={() => void save(draftRef.current)}
                    />
                  </label>
                </div>
              </Space>
            </BuilderItemCard>
          ))}
        </BuilderItemList>
        <Button
          icon={<Plus size={15} />}
          onClick={() => update((current) => ({
            ...current,
            windows: [...current.windows, { days: [1, 2, 3, 4, 5], start: '09:00', end: '17:00' }]
          }), true)}
        >
          Add window
        </Button>
      </Space>
    </Card>
  );
}

function pollWorkingHoursDraft(config: JsonRecord): PollWorkingHoursDraft {
  const schedule = asRecord(config.automationWorkingHours);
  const windows = asArray(schedule.windows).flatMap((value) => {
    const window = asRecord(value);
    const days = asArray(window.days).map(Number).filter((day) => Number.isInteger(day) && day >= 0 && day <= 6);
    const start = stringValue(window.start);
    const end = stringValue(window.end);
    return days.length > 0 && /^\d{2}:\d{2}$/.test(start) && /^\d{2}:\d{2}$/.test(end)
      ? [{ days, start, end }]
      : [];
  });
  return {
    windows: windows.length > 0 ? windows : [
      { days: [0, 1, 2, 3, 4], start: '12:00', end: '23:00' },
      { days: [5, 6], start: '12:00', end: '01:00' }
    ]
  };
}

function validatePollWorkingHours(schedule: PollWorkingHoursDraft): void {
  if (schedule.windows.length < 1 || schedule.windows.length > 28) {
    throw new Error('Configure between 1 and 28 working-hours windows.');
  }
  for (const [index, window] of schedule.windows.entries()) {
    if (window.days.length < 1) throw new Error(`Window ${index + 1} needs at least one weekday.`);
    if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(window.start) || !/^([01]\d|2[0-3]):[0-5]\d$/.test(window.end)) {
      throw new Error(`Window ${index + 1} needs valid opening and closing times.`);
    }
    if (window.start === window.end) throw new Error(`Window ${index + 1} cannot span a full day.`);
  }
}

function PollAssistantCreationPresetsBuilder(
  props: OperatorControlBuilderProps
): ReactElement {
  const { message, modal } = App.useApp();
  const actionEndpoint = props.control.descriptor.ui.builderEndpoints?.actions;
  const actionCatalog = useOptionalPageData<{ actions: WorkflowBuilderAction[] }>(actionEndpoint ? withQueryParams(actionEndpoint, {
    runtimeBindingId: stringValue(props.context.runtimeBindingId), scopeId: stringValue(props.context.scopeId)
  }) : null, props.refreshKey, props.onAuthLost);
  const rootRef = useRef<HTMLDivElement | null>(null);
  const initialPresets = useMemo(
    () => pollCreationPresetDrafts(props.config),
    // The builder is keyed by runtime/scope/plugin. Initializing once prevents
    // a routine auto-save response from replacing the actively edited draft.
    // eslint-disable-next-line react-hooks/exhaustive-deps
    []
  );
  const [presets, setPresets] = useState<PollCreationPresetDraft[]>(initialPresets);
  const presetsRef = useRef(presets);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [focused, setFocused] = useState(false);
  const baselineJson = useRef(JSON.stringify(initialPresets));
  const saveSequence = useRef(0);
  const saveQueue = useRef(createLatestAsyncQueue<PollPresetSaveRequest, boolean>());
  const dirty = JSON.stringify(presets) !== baselineJson.current;

  useEffect(() => {
    presetsRef.current = presets;
  }, [presets]);

  useOperatorDraftActivity({ focused, dirty, saving: saving || saveQueue.current.isRunning() });

  const performSave = useCallback(async (request: PollPresetSaveRequest): Promise<boolean> => {
    let sequence = 0;
    try {
      validatePollCreationPresetDrafts(request.presets);
      const serialized = JSON.stringify(request.presets);
      if (serialized === baselineJson.current) {
        setSaveError('');
        return true;
      }
      sequence = saveSequence.current + 1;
      saveSequence.current = sequence;
      setSaving(true);
      await props.onConfigSaved(
        { ...props.config, creationPresets: request.presets.map(pollCreationPresetRecord) },
        request.successMessage,
        { reloadControls: false, changedConfigPaths: ['creationPresets'] }
      );
      if (sequence === saveSequence.current) {
        baselineJson.current = serialized;
        setSaveError('');
      }
      return true;
    } catch (error) {
      const detail = errorMessage(error);
      if (sequence === 0 || sequence === saveSequence.current) {
        setSaveError(detail);
      }
      if (request.successMessage) message.error(detail);
      return false;
    } finally {
      if (sequence === 0 || sequence === saveSequence.current) setSaving(false);
    }
  }, [message, props]);

  const save = useCallback((
    next: PollCreationPresetDraft[],
    successMessage = ''
  ): Promise<boolean> => saveQueue.current.enqueue(
    { presets: next, successMessage },
    performSave
  ), [performSave]);

  const updatePreset = (
    index: number,
    updater: (current: PollCreationPresetDraft) => PollCreationPresetDraft,
    commit = true
  ) => {
    const next = presetsRef.current.map((preset, candidateIndex) =>
      candidateIndex === index ? updater(preset) : preset
    );
    presetsRef.current = next;
    setPresets(next);
    if (commit) void save(next);
  };

  const addPreset = () => {
    const next = [...presetsRef.current, defaultPollCreationPreset(presetsRef.current)];
    presetsRef.current = next;
    setPresets(next);
    void save(next, 'Poll creation preset added.');
  };

  const deletePreset = (index: number) => {
    const preset = presetsRef.current[index];
    if (!preset) return;
    modal.confirm({
      title: 'Delete poll creation preset?',
      content: `Delete “${preset.label || preset.id}”? Existing and in-progress polls keep their captured policy.`,
      okText: 'Delete preset',
      okButtonProps: { danger: true },
      onOk: async () => {
        const removed = presetsRef.current.filter((_candidate, candidateIndex) => candidateIndex !== index);
        const next = ensureDefaultPollPreset(removed);
        presetsRef.current = next;
        setPresets(next);
        await save(next, 'Poll creation preset deleted.');
      }
    });
  };

  return (
    <div
      ref={rootRef}
      onFocusCapture={() => setFocused(true)}
      onBlurCapture={(event) => {
        if (!event.currentTarget.contains(event.relatedTarget as Node | null)) setFocused(false);
      }}
    >
      <Card
        title="Poll creation presets"
        extra={<Button icon={<Plus size={15} />} onClick={addPreset}>Add preset</Button>}
      >
        <Space direction="vertical" size="middle" style={{ width: '100%' }}>
          <Typography.Text type="secondary">
            The default preset is shared by /poll and natural-language proposals. In guided setup, Ask requests a creator choice, Suggest offers the preset value first, and Fixed requires it. A proposal uses the preset value when the request omits a setting. Other presets can be selected with /poll &lt;preset ID&gt; or /poll create &lt;preset ID&gt;.
          </Typography.Text>
          {saveError ? <Alert type="error" showIcon message="Preset changes were not saved" description={saveError} /> : null}
          {saving ? <Typography.Text type="secondary">Saving…</Typography.Text> : null}
          {presets.length === 0 ? (
            <Empty description="No creation presets. Poll creation uses the full guided flow." />
          ) : (
            <BuilderItemList>
              {presets.map((preset, index) => (
                <BuilderItemCard
                  key={`${index}:${preset.id}`}
                >
                  <Space direction="vertical" size="middle" style={{ width: '100%' }}>
                    <BuilderSection
                      title={preset.label || preset.id || `Preset ${index + 1}`}
                      description={preset.id || 'Enter a stable preset ID'}
                      extra={(
                        <Button
                          danger
                          type="text"
                          aria-label={`Delete ${preset.label || preset.id || 'preset'}`}
                          icon={<Trash2 size={15} />}
                          onClick={() => deletePreset(index)}
                        />
                      )}
                    >
                      <Typography.Text type="secondary">{preset.id || 'Enter a stable preset ID'}</Typography.Text>
                    </BuilderSection>
                    <div className="builder-grid-two">
                      <label>
                        <span>Preset ID</span>
                        <Input
                          value={preset.id}
                          onChange={(event) => updatePreset(index, (current) => ({ ...current, id: event.target.value }), false)}
                          onBlur={() => void save(presetsRef.current)}
                        />
                      </label>
                      <label>
                        <span>Readable label</span>
                        <Input
                          value={preset.label}
                          onChange={(event) => updatePreset(index, (current) => ({ ...current, label: event.target.value }), false)}
                          onBlur={() => void save(presetsRef.current)}
                        />
                      </label>
                    </div>
                    <Space wrap>
                      <Checkbox
                        checked={preset.enabled}
                        onChange={(event) => updatePreset(index, (current) => ({
                          ...current,
                          enabled: event.target.checked,
                          isDefault: event.target.checked ? current.isDefault : false
                        }))}
                      >Enabled</Checkbox>
                      <Checkbox
                        checked={preset.isDefault}
                        disabled={!preset.enabled}
                        onChange={(event) => {
                          const checked = event.target.checked;
                          const next = presetsRef.current.map((candidate, candidateIndex) => ({
                            ...candidate,
                            isDefault: candidateIndex === index ? checked : checked ? false : candidate.isDefault
                          }));
                          presetsRef.current = next;
                          setPresets(next);
                          void save(next);
                        }}
                      >Default for /poll and proposals</Checkbox>
                    </Space>
                    <Typography.Title level={5} className="poll-preset-group-heading">Purpose and tally</Typography.Title>
                    <PollPresetPolicyRow
                      label="Purpose"
                      mode={preset.purpose.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, purpose: { ...current.purpose, mode } }))}
                    >
                      <Select
                        value={preset.purpose.value}
                        options={pollSelectOptions(['decide', 'measure', 'count'])}
                        onChange={(value) => updatePreset(index, (current) => ({ ...current, purpose: { ...current.purpose, value } }))}
                      />
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Decision rule"
                      mode={preset.decideRule.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, decideRule: { ...current.decideRule, mode } }))}
                    >
                      <Space wrap>
                        <Select
                          value={preset.decideRule.kind}
                          style={{ minWidth: 240 }}
                          options={pollSelectOptions(['plurality', 'single_non_transferable', 'approval', 'multiwinner_approval', 'approve_reject'])}
                          onChange={(kind) => updatePreset(index, (current) => ({ ...current, decideRule: { ...current.decideRule, kind } }))}
                        />
                        {['single_non_transferable', 'multiwinner_approval'].includes(preset.decideRule.kind) ? (
                          <InputNumber
                            aria-label="Winner count"
                            min={1}
                            max={12}
                            addonAfter="winners"
                            value={preset.decideRule.seats}
                            onChange={(seats) => updatePreset(index, (current) => ({ ...current, decideRule: { ...current.decideRule, seats: seats ?? 1 } }))}
                          />
                        ) : null}
                        {preset.decideRule.kind === 'approve_reject' ? (
                          <InputNumber
                            aria-label="Approval threshold basis points"
                            min={5_001}
                            max={10_000}
                            addonAfter="basis points"
                            value={preset.decideRule.minimumApprovalBasisPoints}
                            onChange={(minimumApprovalBasisPoints) => updatePreset(index, (current) => ({ ...current, decideRule: { ...current.decideRule, minimumApprovalBasisPoints: minimumApprovalBasisPoints ?? 5_001 } }))}
                          />
                        ) : null}
                      </Space>
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Measurement rule"
                      mode={preset.measureRule.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, measureRule: { ...current.measureRule, mode } }))}
                    >
                      <Select
                        value={preset.measureRule.kind}
                        options={pollSelectOptions(['distribution_single', 'distribution_multiple', 'ordered_scale'])}
                        onChange={(kind) => updatePreset(index, (current) => ({ ...current, measureRule: { ...current.measureRule, kind } }))}
                      />
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Tally unit"
                      mode={preset.countUnit.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, countUnit: { ...current.countUnit, mode } }))}
                    >
                      <Input
                        value={preset.countUnit.value}
                        onChange={(event) => updatePreset(index, (current) => ({ ...current, countUnit: { ...current.countUnit, value: event.target.value } }), false)}
                        onBlur={() => void save(presetsRef.current)}
                      />
                    </PollPresetPolicyRow>
                    <Typography.Title level={5} className="poll-preset-group-heading">Schedule and turnout</Typography.Title>
                    <PollPresetPolicyRow
                      label="Closing"
                      mode={preset.closing.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, closing: { ...current.closing, mode } }))}
                    >
                      <Space wrap>
                        <Select
                          value={preset.closing.kind}
                          options={pollSelectOptions(['duration', 'after_first_non_creator_response', 'manual'])}
                          onChange={(kind) => updatePreset(index, (current) => ({ ...current, closing: { ...current.closing, kind } }))}
                        />
                        {preset.closing.kind !== 'manual' ? (
                          <InputNumber
                            min={1}
                            max={44_640}
                            addonAfter="minutes"
                            value={preset.closing.durationMinutes}
                            onChange={(durationMinutes) => updatePreset(index, (current) => ({ ...current, closing: { ...current.closing, durationMinutes: durationMinutes ?? 1 } }))}
                          />
                        ) : null}
                        {preset.closing.kind === 'after_first_non_creator_response' ? (
                          <InputNumber
                            min={1}
                            max={44_640}
                            addonAfter="timeout minutes"
                            value={preset.closing.activationTimeoutMinutes}
                            onChange={(activationTimeoutMinutes) => updatePreset(index, (current) => ({
                              ...current,
                              closing: {
                                ...current.closing,
                                activationTimeoutMinutes: activationTimeoutMinutes ?? 1
                              }
                            }))}
                          />
                        ) : null}
                      </Space>
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Minimum turnout"
                      mode={preset.quorum.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, quorum: { ...current.quorum, mode } }))}
                    >
                      <Space wrap>
                        <Select
                          value={preset.quorum.kind}
                          options={pollSelectOptions(['none', 'absolute', 'percentage'])}
                          onChange={(kind) => updatePreset(index, (current) => ({ ...current, quorum: { ...current.quorum, kind } }))}
                        />
                        {preset.quorum.kind === 'absolute' ? (
                          <InputNumber
                            min={1}
                            max={100_000}
                            addonAfter="responses"
                            value={preset.quorum.minimumResponses}
                            onChange={(minimumResponses) => updatePreset(index, (current) => ({ ...current, quorum: { ...current.quorum, minimumResponses: minimumResponses ?? 1 } }))}
                          />
                        ) : null}
                        {preset.quorum.kind === 'percentage' ? (
                          <InputNumber
                            min={1}
                            max={10_000}
                            addonAfter="basis points"
                            value={preset.quorum.minimumTurnoutBasisPoints}
                            onChange={(minimumTurnoutBasisPoints) => updatePreset(index, (current) => ({ ...current, quorum: { ...current.quorum, minimumTurnoutBasisPoints: minimumTurnoutBasisPoints ?? 1 } }))}
                          />
                        ) : null}
                      </Space>
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Decision tie handling"
                      mode={preset.tiePolicy.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({ ...current, tiePolicy: { ...current.tiePolicy, mode } }))}
                    >
                      <Select
                        value={preset.tiePolicy.kind}
                        options={pollSelectOptions(['no_decision', 'authorized_choice', 'status_quo', 'random_draw'])}
                        onChange={(kind) => updatePreset(index, (current) => ({ ...current, tiePolicy: { ...current.tiePolicy, kind } }))}
                      />
                    </PollPresetPolicyRow>
                    <Typography.Title level={5} className="poll-preset-group-heading">Ballot and privacy</Typography.Title>
                    <PollPresetPolicyRow
                      label="Ballot delivery"
                      mode={preset.ballotDelivery.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({
                        ...current,
                        ballotDelivery: { ...current.ballotDelivery, mode }
                      }))}
                    >
                      <Select
                        value={preset.ballotDelivery.value}
                        options={pollSelectOptions(['group', 'private'])}
                        onChange={(value) => updatePreset(index, (current) => ({
                          ...current,
                          ballotDelivery: { ...current.ballotDelivery, value },
                          voterDisclosure: value === 'group' && current.voterDisclosure.value === 'hidden'
                            ? { ...current.voterDisclosure, value: 'named' }
                            : current.voterDisclosure
                        }))}
                      />
                    </PollPresetPolicyRow>
                    <PollPresetPolicyRow
                      label="Voter disclosure"
                      mode={preset.voterDisclosure.mode}
                      onMode={(mode) => updatePreset(index, (current) => ({
                        ...current,
                        voterDisclosure: { ...current.voterDisclosure, mode }
                      }))}
                    >
                      <Select
                        value={preset.voterDisclosure.value}
                        options={pollSelectOptions(['named', 'hidden'])}
                        onChange={(value) => updatePreset(index, (current) => ({
                          ...current,
                          voterDisclosure: { ...current.voterDisclosure, value },
                          ballotDelivery: value === 'hidden'
                            ? { ...current.ballotDelivery, value: 'private' }
                            : current.ballotDelivery
                        }))}
                      />
                    </PollPresetPolicyRow>
                    <Typography.Title level={5} className="poll-preset-group-heading">Result actions</Typography.Title>
                    {actionCatalog.error ? <Alert type="warning" message={actionCatalog.error} /> : null}
                    <WorkflowProgramBuilder actions={actionCatalog.data?.actions ?? []} value={preset.outcome?.program}
                      onChange={(program, commit) => updatePreset(index, (current) => {
                        const next = { ...current };
                        if (program) next.outcome = { program }; else delete next.outcome;
                        return next;
                      }, commit)} />
                  </Space>
                </BuilderItemCard>
              ))}
            </BuilderItemList>
          )}
        </Space>
      </Card>
    </div>
  );
}

function PollPresetPolicyRow(props: {
  label: string;
  mode: PollPresetFieldMode;
  onMode: (mode: PollPresetFieldMode) => void;
  children: ReactNode;
}): ReactElement {
  return (
    <Card size="small" title={props.label} className="poll-preset-policy-row">
      <div className="builder-grid-two">
        <label>
          <span>Guided setup</span>
          <Select
            value={props.mode}
            options={pollSelectOptions(['ask', 'suggest', 'fixed'])}
            onChange={props.onMode}
          />
        </label>
        <label>
          <span>Preset value</span>
          {props.children}
        </label>
      </div>
    </Card>
  );
}

function pollCreationPresetDrafts(config: JsonRecord): PollCreationPresetDraft[] {
  return asArray(config.creationPresets).map((value, index) => pollCreationPresetDraft(asRecord(value), index));
}

function pollCreationPresetDraft(value: JsonRecord, index: number): PollCreationPresetDraft {
  const purpose = asRecord(value.purpose);
  const decideRule = asRecord(value.decideRule);
  const measureRule = asRecord(value.measureRule);
  const countUnit = asRecord(value.countUnit);
  const closing = asRecord(value.closing);
  const quorum = asRecord(value.quorum);
  const tiePolicy = asRecord(value.tiePolicy);
  const ballotDelivery = asRecord(value.ballotDelivery);
  const voterDisclosure = asRecord(value.voterDisclosure);
  return {
    ...(asRecord(value.outcome).program ? { outcome: value.outcome as { program: WorkflowProgram } } : {}),
    id: stringValue(value.id, `preset-${index + 1}`),
    label: stringValue(value.label, `Preset ${index + 1}`),
    enabled: value.enabled !== false,
    isDefault: value.isDefault === true,
    purpose: {
      mode: pollPresetMode(purpose.mode),
      value: pollPresetPurpose(purpose.value)
    },
    decideRule: {
      mode: pollPresetMode(decideRule.mode),
      kind: pollDecideRule(decideRule.kind),
      seats: numberValue(decideRule.seats, 1),
      minimumApprovalBasisPoints: numberValue(decideRule.minimumApprovalBasisPoints, 5_001)
    },
    measureRule: {
      mode: pollPresetMode(measureRule.mode),
      kind: pollMeasureRule(measureRule.kind)
    },
    countUnit: {
      mode: pollPresetMode(countUnit.mode),
      value: stringValue(countUnit.value, 'items')
    },
    closing: {
      mode: pollPresetMode(closing.mode),
      kind: ['manual', 'after_first_non_creator_response'].includes(stringValue(closing.kind))
        ? stringValue(closing.kind) as 'manual' | 'after_first_non_creator_response'
        : 'duration',
      durationMinutes: numberValue(closing.durationMinutes, 1_440),
      activationTimeoutMinutes: numberValue(closing.activationTimeoutMinutes, 120)
    },
    quorum: {
      mode: pollPresetMode(quorum.mode),
      kind: ['absolute', 'percentage'].includes(stringValue(quorum.kind))
        ? stringValue(quorum.kind) as 'absolute' | 'percentage'
        : 'none',
      minimumResponses: numberValue(quorum.minimumResponses, 1),
      minimumTurnoutBasisPoints: numberValue(quorum.minimumTurnoutBasisPoints, 5_000)
    },
    tiePolicy: {
      mode: pollPresetMode(tiePolicy.mode),
      kind: ['authorized_choice', 'status_quo', 'random_draw'].includes(stringValue(tiePolicy.kind))
        ? stringValue(tiePolicy.kind) as 'authorized_choice' | 'status_quo' | 'random_draw'
        : 'no_decision'
    },
    ballotDelivery: {
      mode: pollPresetMode(ballotDelivery.mode),
      value: stringValue(ballotDelivery.value) === 'private' ? 'private' : 'group'
    },
    voterDisclosure: {
      mode: pollPresetMode(voterDisclosure.mode),
      value: stringValue(voterDisclosure.value) === 'hidden' ? 'hidden' : 'named'
    }
  };
}

function defaultPollCreationPreset(current: PollCreationPresetDraft[]): PollCreationPresetDraft {
  let ordinal = current.length + 1;
  const ids = new Set(current.map((preset) => preset.id));
  while (ids.has(`preset-${ordinal}`)) ordinal += 1;
  return pollCreationPresetDraft({
    id: `preset-${ordinal}`,
    label: `Preset ${ordinal}`,
    isDefault: !current.some((preset) => preset.enabled && preset.isDefault)
  }, ordinal - 1);
}

function ensureDefaultPollPreset(presets: PollCreationPresetDraft[]): PollCreationPresetDraft[] {
  if (presets.some((preset) => preset.enabled && preset.isDefault)) return presets;
  const firstEnabled = presets.findIndex((preset) => preset.enabled);
  return firstEnabled < 0
    ? presets
    : presets.map((preset, index) => ({ ...preset, isDefault: index === firstEnabled }));
}

function pollCreationPresetRecord(preset: PollCreationPresetDraft): JsonRecord {
  return {
    ...(preset.outcome ? { outcome: preset.outcome } : {}),
    id: preset.id.trim(),
    label: preset.label.trim(),
    enabled: preset.enabled,
    isDefault: preset.isDefault,
    purpose: preset.purpose,
    decideRule: preset.decideRule,
    measureRule: preset.measureRule,
    countUnit: { ...preset.countUnit, value: preset.countUnit.value.trim() },
    closing: preset.closing,
    quorum: preset.quorum,
    tiePolicy: preset.tiePolicy,
    ballotDelivery: preset.ballotDelivery,
    voterDisclosure: preset.voterDisclosure
  };
}

function validatePollCreationPresetDrafts(presets: PollCreationPresetDraft[]): void {
  const ids = new Set<string>();
  let defaults = 0;
  for (const preset of presets) {
    if (!/^[a-z0-9]+(?:[._-][a-z0-9]+)*$/.test(preset.id)) {
      throw new Error(`Preset ID “${preset.id}” must use lowercase letters, numbers, dots, underscores, or hyphens.`);
    }
    if (ids.has(preset.id)) throw new Error(`Preset ID “${preset.id}” is duplicated.`);
    ids.add(preset.id);
    if (!preset.label.trim()) throw new Error(`Preset ${preset.id} needs a readable label.`);
    if (!preset.countUnit.value.trim()) throw new Error(`Preset ${preset.id} needs a non-empty Tally unit.`);
    if (preset.enabled && preset.isDefault) defaults += 1;
    if (
      preset.tiePolicy.mode === 'fixed'
      && preset.tiePolicy.kind === 'status_quo'
      && (preset.decideRule.mode !== 'fixed' || preset.decideRule.kind !== 'approve_reject')
    ) {
      throw new Error(`Preset ${preset.id} may fix status quo only with a fixed approve/reject rule.`);
    }
    if (
      preset.ballotDelivery.mode === 'fixed'
      && preset.ballotDelivery.value === 'group'
      && preset.voterDisclosure.mode === 'fixed'
      && preset.voterDisclosure.value === 'hidden'
    ) {
      throw new Error(`Preset ${preset.id} cannot combine fixed group delivery with hidden voters.`);
    }
  }
  if (defaults > 1) throw new Error('Only one enabled preset may be the default.');
}

function pollPresetMode(value: unknown): PollPresetFieldMode {
  return value === 'suggest' || value === 'fixed' ? value : 'ask';
}

function pollPresetPurpose(value: unknown): PollPresetPurpose {
  return value === 'measure' || value === 'count' ? value : 'decide';
}

function pollDecideRule(value: unknown): PollCreationPresetDraft['decideRule']['kind'] {
  return ['single_non_transferable', 'approval', 'multiwinner_approval', 'approve_reject'].includes(stringValue(value))
    ? stringValue(value) as PollCreationPresetDraft['decideRule']['kind']
    : 'plurality';
}

function pollMeasureRule(value: unknown): PollCreationPresetDraft['measureRule']['kind'] {
  return ['distribution_multiple', 'ordered_scale'].includes(stringValue(value))
    ? stringValue(value) as PollCreationPresetDraft['measureRule']['kind']
    : 'distribution_single';
}

function pollSelectOptions<T extends string>(values: readonly T[]): Array<{ value: T; label: string }> {
  return values.map((value) => ({
    value,
    label: value.replaceAll('_', ' ').replace(/\b\w/g, (character) => character.toUpperCase())
  }));
}

function operatorControlBuilderKey(builderId: string, context: JsonRecord): string {
  return [
    builderId,
    builderContextValue(context, 'runtimeBindingId'),
    builderContextValue(context, 'scopeId'),
    builderContextValue(context, 'pluginId')
  ].join(':');
}

function PluginOperationPermissions(props: OperatorControlBuilderProps): ReactElement {
  const runtimeBindingId = stringValue(props.context.runtimeBindingId);
  const scopeId = stringValue(props.context.scopeId);
  const pluginId = stringValue(props.context.pluginId);
  const permissions = useOptionalPageData<JsonRecord>(scopeId && runtimeBindingId
    ? withQueryParams('/api/v1/permissions', { runtimeBindingId, filter: scopeId, scopeId }) : null,
    props.refreshKey, props.onAuthLost);
  const operations = asArray(props.control.descriptor.defaultValue).map(asRecord);
  const inventory = asRecord(permissions.data?.scopeAccess);
  return <AsyncBoundary state={permissions}>{data => <Space direction="vertical" className="full-width">
    {operations.map(operation => {
      const action = stringValue(operation.action);
      const title = stringValue(operation.title);
      const overrides = asArray(data.overrides).map(asRecord).filter(row => row.scopeId === scopeId && row.permissionAction === action);
      const accounts = eventPermissionAccounts(inventory, overrides, scopeId);
      return <Card key={stringValue(operation.id)} title={title}>
        <Typography.Paragraph>{stringValue(operation.description)}</Typography.Paragraph>
        <DesiredPermissionSelector action={action} pluginId={pluginId} scopeAccess={inventory}
          scopeMemberAccess={operation.defaultAccess === 'scope-member' ||
            (typeof operation.allowScopeMembersConfigPath === 'string'
              && operation.allowScopeMembersConfigPath.split('.').reduce<unknown>((value, key) => asRecord(value)[key], props.config) === true)}
          pluginEnablementRequired={operation.defaultAccess !== 'bot-admin'}
          requireMembership={operation.requiresScopeMembership === true || operation.defaultAccess === 'scope-member'}
          resourceVisibility={operation.defaultAccess === 'resource-visibility'}
          accounts={accounts} overrides={overrides} scopeId={scopeId} runtimeBindingId={runtimeBindingId}
          inventoryLoading={permissions.loading} subjectLabel={title} reason={title}
          successMessage="Access saved." onApplied={permissions.reload} />
      </Card>;
    })}
  </Space>}</AsyncBoundary>;
}

interface DesiredPermissionSelectorProps {
  action: string;
  pluginId: string;
  scopeMemberAccess: boolean;
  requireMembership?: boolean | undefined;
  pluginEnablementRequired?: boolean | undefined;
  resourceVisibility?: boolean | undefined;
  scopeAccess: JsonRecord;
  previousAction?: string | undefined;
  accounts: JsonRecord[];
  overrides: JsonRecord[];
  scopeId: string;
  runtimeBindingId: string;
  inventoryLoading: boolean;
  subjectLabel: string;
  reason: string;
  successMessage: string;
  onBeforeApply?: (() => Promise<boolean>) | undefined;
  onApplied: () => void | Promise<void>;
}

export function DesiredPermissionSelector(props: DesiredPermissionSelectorProps): ReactElement {
  const { message, modal } = App.useApp();
  const [draftSelection, setDraftSelection] = useState<string[]>([]);
  const [permissionSaveError, setPermissionSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const [memberSearch, setMemberSearch] = useState('');
  const [accessFilter, setAccessFilter] = useState<'all' | 'allowed' | 'denied'>('all');
  const [refreshingMembers, setRefreshingMembers] = useState(false);
  const permissionConfirmOpen = useRef(false);
  const saveInFlight = useRef<Promise<void> | null>(null);
  const previousAction = props.previousAction && props.previousAction !== props.action
    ? props.previousAction
    : undefined;
  const sourceAction = previousAction ?? props.action;
  const selectableAccounts = props.accounts.filter((account) => Boolean(eventAccountIdentityId(account)));
  const currentSelection = eventPermissionSelection(sourceAction, selectableAccounts, props.overrides);
  const currentSelectionKey = JSON.stringify({ sourceAction, currentSelection });
  const desiredIdentityIds = uniqueStrings(draftSelection).sort();
  const changed = Boolean(previousAction) || JSON.stringify(desiredIdentityIds) !== JSON.stringify(currentSelection);

  useEffect(() => {
    setDraftSelection(currentSelection);
  }, [currentSelectionKey]);

  const accessRows = permissionAccessRows({
    accounts: selectableAccounts, overrides: props.overrides, action: sourceAction,
    explicitIdentityIds: desiredIdentityIds, allowScopeMembers: props.scopeMemberAccess,
    requireMembership: props.requireMembership, resourceVisibility: props.resourceVisibility,
    pluginEnabled: props.pluginEnablementRequired === false || asArray(props.scopeAccess.enabledPluginIds).includes(props.pluginId)
  });
  const members = accessRows.filter(row => row.currentMember);
  const allowedCount = members.filter(row => row.allowed).length;
  const visibleRows = accessRows.filter(row =>
    (accessFilter === 'all' || (accessFilter === 'allowed' ? row.allowed : !row.allowed)) &&
    `${eventAccountSearchText(row.account)} ${row.identityId} ${row.source}`.toLowerCase().includes(memberSearch.toLowerCase())
  ).sort((left, right) => Number(right.currentMember) - Number(left.currentMember));
  const failedGroups = asArray(props.scopeAccess.groups).map(asRecord).filter(group => group.participantSyncStatus === 'failed');

  const applyPermissionSelection = (notifyWhenUnchanged = true, selection = desiredIdentityIds) => {
    if (permissionConfirmOpen.current || saveInFlight.current) {
      return;
    }
    if (!previousAction && JSON.stringify(selection) === JSON.stringify(currentSelection)) {
      if (notifyWhenUnchanged) {
        message.info(`No ${props.subjectLabel.toLowerCase()} changes to apply.`);
      }
      return;
    }
    permissionConfirmOpen.current = true;
    modal.confirm({
      title: `Apply ${props.subjectLabel.toLowerCase()}`,
      content: previousAction
        ? `Replace explicit ALLOW overrides for ${props.action} with the ${selection.length} selected identities and atomically clear overrides for ${previousAction}?`
        : `Apply ${selection.length} explicit grants for ${props.action}? Access provided by scope membership and roles remains active.`,
      okButtonProps: { danger: true, loading: saving },
      onCancel: () => {
        setDraftSelection(currentSelection);
        setPermissionSaveError('');
      },
      onOk: async () => {
        if (saveInFlight.current) {
          return saveInFlight.current;
        }
        const save = (async () => {
          if (props.onBeforeApply) {
            const saved = await props.onBeforeApply();
            if (!saved) {
              throw new Error('Save the related configuration before applying permissions.');
            }
          }
          await runOperatorAction('permission.reconcileAllows', {
            action: props.action,
            ...(previousAction ? { previousAction } : {}),
            scopeId: props.scopeId,
            runtimeBindingId: props.runtimeBindingId,
            identityIds: selection,
            confirm: true,
            reason: props.reason
          });
          setPermissionSaveError('');
          message.success(props.successMessage);
          await props.onApplied();
        })();
        saveInFlight.current = save;
        setSaving(true);
        try {
          await save;
        } catch (error) {
          const text = errorMessage(error);
          setPermissionSaveError(text);
          message.error(text);
        } finally {
          saveInFlight.current = null;
          setSaving(false);
        }
      },
      afterClose: () => {
        permissionConfirmOpen.current = false;
      }
    });
  };

  return (
    <Space direction="vertical" size={8} className="full-width">
      <Typography.Text strong>
        {changed ? 'Draft: ' : ''}{allowedCount} of {members.length} current members have access
      </Typography.Text>
      <Typography.Text type="secondary">
        {members.length - allowedCount} without access · {currentSelection.length} explicit grants
      </Typography.Text>
      <Input.Search allowClear placeholder="Search all members" value={memberSearch} onChange={event => setMemberSearch(event.target.value)} />
      <Space wrap>
        <Radio.Group size="small" value={accessFilter} onChange={event => setAccessFilter(event.target.value)}
          options={[{ label: 'All', value: 'all' }, { label: 'With access', value: 'allowed' }, { label: 'Without access', value: 'denied' }]} />
        <Button size="small" icon={<RefreshCw size={14} />} loading={refreshingMembers} disabled={saving}
          onClick={async () => {
            setRefreshingMembers(true);
            try {
              await runOperatorAction<JsonRecord>('account.refreshKnownAccounts', { runtimeBindingId: props.runtimeBindingId });
              await props.onApplied();
            } catch (error) { message.error(errorMessage(error)); }
            finally { setRefreshingMembers(false); }
          }}>Refresh members</Button>
      </Space>
      {failedGroups.length ? <Alert type="warning" showIcon message="Membership sync needs attention"
        description={`Access uses the last recorded membership. Could not refresh: ${failedGroups.map(group => stringValue(group.displayName)).join(', ')}.`} /> : null}
      <div className="permission-member-list" role="group" aria-label={`${props.subjectLabel} members`}>
        {visibleRows.map(row => (
          <div className="permission-member-row" key={row.identityId}>
            <Tooltip title={row.inherited ? `${row.source} grants this access independently of explicit user grants.` : undefined}>
              <Checkbox checked={row.allowed} disabled={!row.editable || props.inventoryLoading || saving}
                onChange={event => {
                  const next = event.target.checked ? uniqueStrings([...desiredIdentityIds, row.identityId]).sort()
                    : desiredIdentityIds.filter(id => id !== row.identityId);
                  setDraftSelection(next);
                  applyPermissionSelection(false, next);
                }}>{eventAccountLabel(row.account)}</Checkbox>
            </Tooltip>
            <Typography.Text type="secondary">{row.source}{row.explicit && row.source !== 'Explicit grant' ? ' · explicit grant saved' : ''}</Typography.Text>
          </div>
        ))}
        {!visibleRows.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching members" /> : null}
      </div>
      <Space wrap>
        <Button
          icon={<ShieldAlert size={15} />}
          loading={saving}
          disabled={!changed || props.inventoryLoading || saving}
          onClick={() => applyPermissionSelection()}
        >
          Apply permission changes
        </Button>
        {changed ? <Typography.Text type="warning">{draftSelection.length} explicit grants in an unapplied draft</Typography.Text> : null}
      </Space>
      {changed ? (
        <Alert
          type="warning"
          showIcon
          message="Permission changes are not applied"
          description="Review and confirm the permission change, or choose Apply permission changes as a fallback."
        />
      ) : null}
      {permissionSaveError ? (
        <Alert
          type="error"
          showIcon
          message="Permission changes were not saved"
          description={permissionSaveError}
        />
      ) : null}
      {!selectableAccounts.length ? (
        <Empty
          image={Empty.PRESENTED_IMAGE_SIMPLE}
          description={props.inventoryLoading ? 'Loading accounts' : 'No scoped accounts with canonical identities found'}
        />
      ) : null}
    </Space>
  );
}

function EffectiveScopeMembershipToggle(props: {
  checked: boolean;
  saving?: boolean | undefined;
  label: string;
  successMessage: string;
  onChange: (checked: boolean) => Promise<void>;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [saveError, setSaveError] = useState('');
  const [saving, setSaving] = useState(false);
  const confirmOpen = useRef(false);
  const saveInFlight = useRef<Promise<void> | null>(null);
  const checkedValue = useRef(props.checked);
  checkedValue.current = props.checked;

  const confirmChange = (nextValue: boolean) => {
    if (nextValue === checkedValue.current || confirmOpen.current || saveInFlight.current) {
      return;
    }
    confirmOpen.current = true;
    modal.confirm({
      title: `${nextValue ? 'Enable' : 'Disable'} managed-scope access?`,
      content: nextValue
        ? 'This independently allows active members of any managed group enrolled in the effective scope. New members qualify once active; former members stop qualifying.'
        : 'Effective-scope membership will stop granting this access. Explicit user grants remain unchanged.',
      okText: nextValue ? 'Enable access' : 'Disable access',
      okButtonProps: { danger: true },
      onOk: async () => {
        if (saveInFlight.current) {
          return saveInFlight.current;
        }
        if (nextValue === checkedValue.current) {
          return;
        }
        const save = props.onChange(nextValue);
        saveInFlight.current = save;
        setSaving(true);
        try {
          await save;
          checkedValue.current = nextValue;
          setSaveError('');
          message.success(props.successMessage);
        } catch (error) {
          const text = errorMessage(error);
          setSaveError(text);
          message.error(text);
        } finally {
          saveInFlight.current = null;
          setSaving(false);
        }
      },
      afterClose: () => {
        confirmOpen.current = false;
      }
    });
  };

  return (
    <Space direction="vertical" size={2} className="full-width">
      <Checkbox
        checked={props.checked}
        disabled={props.saving || saving}
        onChange={(event) => confirmChange(event.target.checked)}
      >
        {props.saving || saving ? 'Saving managed-scope access…' : props.label}
      </Checkbox>
      <Typography.Text type="secondary">
        Evaluated independently from explicit grants using active membership in any managed group enrolled in this effective scope. New members qualify once active; former members stop qualifying.
      </Typography.Text>
      {saveError ? (
        <Alert type="error" showIcon message="Managed-scope access was not saved" description={saveError} />
      ) : null}
    </Space>
  );
}

function NlAssistantAccessPanel(props: {
  config: JsonRecord;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement {

  const [localRefresh, setLocalRefresh] = useState(0);
  const [allowScopeMemberMentions, setAllowScopeMemberMentions] = useState(() =>
    asRecord(props.config.access).allowScopeMemberMentions === true
  );
  const permissions = useOptionalPageData<JsonRecord>(
    props.runtimeBindingId && props.scopeId
      ? withQueryParams('/api/v1/permissions', { runtimeBindingId: props.runtimeBindingId, filter: props.scopeId, scopeId: props.scopeId })
      : null,
    props.refreshKey + localRefresh,
    props.onAuthLost
  );

  useEffect(() => {
    setAllowScopeMemberMentions(asRecord(props.config.access).allowScopeMemberMentions === true);
  }, [props.config]);

  const inventory = asRecord(permissions.data?.scopeAccess);
  const inventoryLoading = permissions.loading;
  const inventoryError = permissions.error;
  const overrideRows = asArray(permissions.data?.overrides).map(asRecord)
    .filter((override) =>
      stringValue(override.scopeId) === props.scopeId &&
      stringValue(override.permissionAction) === ASSISTANT_ALLOWED_PERMISSION
    );
  const accounts = eventPermissionAccounts(inventory, overrideRows, props.scopeId);

  const saveScopeMemberAccess = async (nextValue: boolean) => {
    const previous = allowScopeMemberMentions;
    setAllowScopeMemberMentions(nextValue);
    try {
      await props.onConfigSaved({
        ...props.config,
        access: {
          ...asRecord(props.config.access),
          allowScopeMemberMentions: nextValue
        }
      }, '', { reloadControls: false });
    } catch (error) {
      setAllowScopeMemberMentions(previous);
      throw error;
    }
  };

  return (
    <Card title="Assistant access">
      <Space direction="vertical" size="middle" className="full-width">
        <Typography.Text type="secondary">{ASSISTANT_ALLOWED_PERMISSION}</Typography.Text>
        {inventoryError ? <Alert type="error" showIcon message="Unable to load accounts" description={inventoryError} /> : null}
        <AsyncBoundary state={permissions}>
          {() => (
            <>
              <DesiredPermissionSelector
                action={ASSISTANT_ALLOWED_PERMISSION}
                pluginId="official.nl-assistant"
                scopeMemberAccess={allowScopeMemberMentions}
                scopeAccess={inventory}
                accounts={accounts}
                overrides={overrideRows}
                scopeId={props.scopeId}
                runtimeBindingId={props.runtimeBindingId}
                inventoryLoading={inventoryLoading}
                subjectLabel="Assistant access"
                reason="Natural-language assistant access"
                successMessage="Assistant access saved."
                onApplied={() => {
                  permissions.reload();
                  props.onChanged();
                  setLocalRefresh((value) => value + 1);
                }}
              />
              <EffectiveScopeMembershipToggle
                checked={allowScopeMemberMentions}
                label="Allow active managed-scope members to use the assistant"
                successMessage="Assistant managed-scope access saved."
                onChange={saveScopeMemberAccess}
              />
            </>
          )}
        </AsyncBoundary>
      </Space>
    </Card>
  );
}

type PiwigoScopeAccessKey = 'allowScopeMemberUploads';
type PiwigoScopeAccessDraft = Record<PiwigoScopeAccessKey, boolean>;

function PiwigoGalleryAccessPanel(props: {
  config: JsonRecord;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement {

  const [localRefresh, setLocalRefresh] = useState(0);
  const initialAccess = (): PiwigoScopeAccessDraft => ({
    allowScopeMemberUploads: asRecord(props.config.access).allowScopeMemberUploads === true
  });
  const [allowScopeMemberUploads, setAllowScopeMemberUploads] = useState(() => initialAccess().allowScopeMemberUploads);
  const accessDraftRef = useRef<PiwigoScopeAccessDraft>(initialAccess());
  const pendingAccessKeysRef = useRef(new Set<PiwigoScopeAccessKey>());
  const permissions = useOptionalPageData<JsonRecord>(
    props.runtimeBindingId && props.scopeId
      ? withQueryParams('/api/v1/permissions', { runtimeBindingId: props.runtimeBindingId, filter: props.scopeId, scopeId: props.scopeId })
      : null,
    props.refreshKey + localRefresh,
    props.onAuthLost
  );

  useEffect(() => {
    const access = asRecord(props.config.access);
    const nextDraft = { ...accessDraftRef.current };
    if (!pendingAccessKeysRef.current.has('allowScopeMemberUploads')) {
      nextDraft.allowScopeMemberUploads = access.allowScopeMemberUploads === true;
    }
    accessDraftRef.current = nextDraft;
    setAllowScopeMemberUploads(nextDraft.allowScopeMemberUploads);
  }, [props.config]);

  const inventory = asRecord(permissions.data?.scopeAccess);
  const inventoryLoading = permissions.loading;
  const inventoryError = permissions.error;
  const overrideRows = asArray(permissions.data?.overrides).map(asRecord)
    .filter((override) =>
      stringValue(override.scopeId) === props.scopeId &&
      stringValue(override.permissionAction) === PIWIGO_UPLOAD_PERMISSION
    );
  const accounts = eventPermissionAccounts(inventory, overrideRows, props.scopeId);

  const saveScopeMemberAccess = async (key: PiwigoScopeAccessKey, nextValue: boolean): Promise<void> => {
    const previousValue = accessDraftRef.current[key];
    const nextDraft = { ...accessDraftRef.current, [key]: nextValue };
    accessDraftRef.current = nextDraft;
    pendingAccessKeysRef.current.add(key);
    setAllowScopeMemberUploads(nextValue);
    try {
      await props.onConfigSaved({
        ...props.config,
        access: {
          ...asRecord(props.config.access),
          ...nextDraft
        }
      }, '', {
        reloadControls: false,
        changedConfigPaths: [`access.${key}`]
      });
    } catch (error) {
      if (accessDraftRef.current[key] === nextValue) {
        accessDraftRef.current = { ...accessDraftRef.current, [key]: previousValue };
        setAllowScopeMemberUploads(previousValue);
      }
      throw error;
    } finally {
      pendingAccessKeysRef.current.delete(key);
    }
  };

  return (
    <Card title="Gallery access">
      <Space direction="vertical" size="large" className="full-width">
        {inventoryError ? <Alert type="error" showIcon message="Unable to load accounts" description={inventoryError} /> : null}
        <AsyncBoundary state={permissions}>
          {() => (
            <>
              <PiwigoPermissionSelector
                title="Upload access"
                description="People who may start and finalize gallery uploads."
                permissionAction={PIWIGO_UPLOAD_PERMISSION}
                reason="Piwigo gallery upload access"
                accounts={accounts}
                overrides={overrideRows}
                scopeId={props.scopeId}
                runtimeBindingId={props.runtimeBindingId}
                inventoryLoading={inventoryLoading}
                scopeMemberChecked={allowScopeMemberUploads}
                scopeAccess={inventory}
                onScopeMemberChange={(nextValue) => saveScopeMemberAccess('allowScopeMemberUploads', nextValue)}
                onChanged={() => {
                  permissions.reload();
                  props.onChanged();
                  setLocalRefresh((value) => value + 1);
                }}
              />
              {!accounts.length ? (
                <Empty
                  image={Empty.PRESENTED_IMAGE_SIMPLE}
                  description={inventoryLoading ? 'Loading accounts' : 'No scoped accounts found'}
                />
              ) : null}
            </>
          )}
        </AsyncBoundary>
      </Space>
    </Card>
  );
}

function PiwigoPermissionSelector(props: {
  title: string;
  description: string;
  permissionAction: string;
  reason: string;
  accounts: JsonRecord[];
  overrides: JsonRecord[];
  scopeId: string;
  runtimeBindingId: string;
  inventoryLoading: boolean;
  scopeMemberChecked: boolean;
  scopeAccess: JsonRecord;
  onScopeMemberChange: (nextValue: boolean) => Promise<void>;
  onChanged: () => void;
}): ReactElement {
  return (
    <Space direction="vertical" size={8} className="event-permission-inline full-width">
      <Space direction="vertical" size={0}>
        <Typography.Text strong>{props.title}</Typography.Text>
        <Typography.Text type="secondary">{props.description}</Typography.Text>
        <Typography.Text type="secondary">{props.permissionAction}</Typography.Text>
      </Space>
      <DesiredPermissionSelector
        action={props.permissionAction}
        pluginId="official.piwigo-gallery"
        scopeMemberAccess={props.scopeMemberChecked}
        scopeAccess={props.scopeAccess}
        accounts={props.accounts}
        overrides={props.overrides}
        scopeId={props.scopeId}
        runtimeBindingId={props.runtimeBindingId}
        inventoryLoading={props.inventoryLoading}
        subjectLabel={props.title}
        reason={props.reason}
        successMessage={`${props.title} saved.`}
        onApplied={props.onChanged}
      />
      <EffectiveScopeMembershipToggle
        checked={props.scopeMemberChecked}
        label="Allow active managed-scope members to upload"
        successMessage={`${props.title} managed-scope access saved.`}
        onChange={props.onScopeMemberChange}
      />
    </Space>
  );
}

function secretConfigured(control: ControlValueResponse | undefined): boolean {
  return asRecord(control?.effectiveValue).configured === true;
}

function EventsProfileCalendarSubscription(props: {
  control: ControlValueResponse;
  calendar: EventCalendarDraft;
  scopeId: string;
  calendarId: string;
  runtimeBindingId: string;
  refreshKey: number;
  savingCalendar: boolean;
  onAuthLost: () => void;
  onCalendarChanged: (patch: Partial<EventCalendarDraft>) => void;
  onCalendarSaved: (patch: Partial<EventCalendarDraft>, successMessage?: string) => Promise<void>;
}): ReactElement {
  const { message } = App.useApp();
  const [publishing, setPublishing] = useState(false);
  const endpointParams = { scopeId: props.scopeId, calendarId: props.calendarId };
  const statePath = props.scopeId && props.calendarId && props.runtimeBindingId
    ? withQueryParams(builderEndpoint(props.control, 'calendarState', endpointParams), { runtimeBindingId: props.runtimeBindingId })
    : null;
  const info = useOptionalPageData<JsonRecord>(
    statePath,
    props.refreshKey,
    props.onAuthLost
  );
  const publishCalendar = async () => {
    const publication = asRecord(info.data?.publication);
    if (publication.enabled !== true) {
      message.warning('Enable calendar publication before publishing.');
      return;
    }
    setPublishing(true);
    try {
      await api(withQueryParams(builderEndpoint(props.control, 'publish', endpointParams), { runtimeBindingId: props.runtimeBindingId }), { method: 'POST' });
      message.success('Calendar published.');
      info.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setPublishing(false);
    }
  };
  return (
    <AsyncBoundary state={info}>
      {(data) => {
        const exportStatus = asRecord(data.exportStatus);
        const generatedAt = stringValue(exportStatus.generatedAt);
        const generatedEventCount = numberValue(exportStatus.generatedEventCount);
        const icsFileUpdatedAt = stringValue(exportStatus.icsFileUpdatedAt);
        const publication = asRecord(data.publication);
        const publicationEnabled = publication.enabled === true;
        const publicationConfigured = publication.configured === true;
        const publicationSubscriptionUrl = stringValue(publication.subscriptionUrl);
        const publicationCalendarUrl = stringValue(publication.calendarUrl);
        const publicationFeedId = stringValue(publication.feedId);
        const publicationLabel = stringValue(publication.label);
        const publicationMessage = stringValue(publication.message);
        const publicationUpdatedAt = stringValue(publication.updatedAt);
        const publicationLastSuccessAt = stringValue(publication.lastSuccessAt);
        const publicationLastErrorAt = stringValue(publication.lastErrorAt);
        const publicationLastError = stringValue(publication.lastError);
        const publicationStatus = publicationEnabled ? (publicationConfigured ? 'configured' : 'needs URL') : 'disabled';
        return (
          <Space direction="vertical" className="full-width" size="middle">
            <div className="events-calendar-hosting-grid">
              <section className="events-calendar-hosting-panel">
                <div className="events-calendar-hosting-head">
                  <div>
                    <Typography.Text strong>Local ICS export</Typography.Text>
                    <Typography.Text type="secondary">Owner-only calendar generation inside the operator console.</Typography.Text>
                  </div>
                  <StatusTag value="private" />
                </div>
                <Alert
                  type="warning"
                  showIcon
                  message="External calendar subscriptions are unavailable"
                  description="Every operator-console API requires the sole-owner browser session. A future scoped machine capability is required before external subscribers can access generated calendars."
                />
                <Descriptions bordered size="small" column={1}>
                  <Descriptions.Item label="Export"><StatusTag value={data.enabled ? 'enabled' : 'disabled'} /></Descriptions.Item>
                  <Descriptions.Item label="Generated ICS">{generatedAt || 'Not generated yet'}</Descriptions.Item>
                  <Descriptions.Item label="Events in feed">{generatedEventCount}</Descriptions.Item>
                  <Descriptions.Item label="Local file updated">{icsFileUpdatedAt || 'No local file'}</Descriptions.Item>
                </Descriptions>
              </section>

              <section className="events-calendar-hosting-panel">
                <div className="events-calendar-hosting-head">
                  <div>
                    <Typography.Text strong>Hosted ICS publication</Typography.Text>
                    <Typography.Text type="secondary">Push the generated calendar feed to an operator-configured receiver.</Typography.Text>
                  </div>
                  <StatusTag value={publicationStatus} />
                </div>
                <div className="page-grid two-column">
                  <div className="events-field">
                    <Checkbox
                      checked={props.calendar.publication.enabled}
                      disabled={props.savingCalendar}
                      onChange={(event) => void props.onCalendarSaved({
                        publication: { ...props.calendar.publication, enabled: event.target.checked }
                      }, event.target.checked ? 'Hosted ICS publication enabled.' : 'Hosted ICS publication disabled.')}
                    >
                      Enable hosted ICS publication
                    </Checkbox>
                  </div>
                  <label className="events-field">
                    <span>Publication POST URL</span>
                    <Input
                      disabled={!props.calendar.publication.enabled}
                      placeholder="https://example.test/calendar/publish"
                      value={props.calendar.publication.endpointUrl}
                      onChange={(event) => props.onCalendarChanged({
                        publication: { ...props.calendar.publication, endpointUrl: event.target.value }
                      })}
                      onBlur={(event) => void props.onCalendarSaved({
                        publication: { ...props.calendar.publication, endpointUrl: event.target.value }
                      })}
                    />
                  </label>
                  <Alert
                    type="info"
                    showIcon
                    message="The publisher uses the dedicated file-backed deployment calendar secret. No secret is stored in this calendar configuration."
                  />
                  <label className="events-field">
                    <span>Secret field</span>
                    <Input
                      disabled={!props.calendar.publication.enabled}
                      placeholder="bot_secret"
                      value={props.calendar.publication.secretFieldName}
                      onChange={(event) => props.onCalendarChanged({
                        publication: { ...props.calendar.publication, secretFieldName: event.target.value }
                      })}
                      onBlur={(event) => void props.onCalendarSaved({
                        publication: { ...props.calendar.publication, secretFieldName: event.target.value }
                      })}
                    />
                  </label>
                  <label className="events-field">
                    <span>Published feed ID</span>
                    <Input
                      disabled={!props.calendar.publication.enabled}
                      placeholder={props.calendar.id}
                      value={props.calendar.publication.feedId}
                      onChange={(event) => props.onCalendarChanged({
                        publication: { ...props.calendar.publication, feedId: event.target.value }
                      })}
                      onBlur={(event) => void props.onCalendarSaved({
                        publication: { ...props.calendar.publication, feedId: event.target.value }
                      })}
                    />
                  </label>
                  <label className="events-field">
                    <span>Published feed label</span>
                    <BuilderTokenTemplateInput label="Feed label" textPath={['publication', 'label']} value={props.calendar.publication.label} variables={[]} templateDialect="token-substitution-v1"
                      onChange={label => props.onCalendarChanged({ publication: { ...props.calendar.publication, label } })}
                      onCommit={label => void props.onCalendarSaved({ publication: { ...props.calendar.publication, label } })} />
                  </label>
                </div>
                <Descriptions bordered size="small" column={1}>
                  <Descriptions.Item label="Feed scope">{publicationEnabled ? props.scopeId : 'Disabled'}</Descriptions.Item>
                  <Descriptions.Item label="Feed ID">{publicationEnabled ? publicationFeedId || 'Use calendar ID' : 'Disabled'}</Descriptions.Item>
                  <Descriptions.Item label="Feed label">{publicationEnabled ? publicationLabel || 'Use calendar label' : 'Disabled'}</Descriptions.Item>
                  <Descriptions.Item label="Subscription URL">{publicationSubscriptionUrl || 'No published subscription URL'}</Descriptions.Item>
                  {publicationUpdatedAt ? <Descriptions.Item label="Last publish">{publicationUpdatedAt}</Descriptions.Item> : null}
                  {publicationLastSuccessAt ? <Descriptions.Item label="Last successful push">{publicationLastSuccessAt}</Descriptions.Item> : null}
                  {publicationLastErrorAt ? <Descriptions.Item label="Last push error time">{publicationLastErrorAt}</Descriptions.Item> : null}
                </Descriptions>
                {publicationMessage ? <Typography.Text>{publicationMessage}</Typography.Text> : null}
                {publicationLastError ? <Typography.Text type="danger">{publicationLastError}</Typography.Text> : null}
                <Space wrap>
                  <Button type={publicationEnabled && publicationConfigured ? 'primary' : 'default'} icon={<Upload size={15} />} loading={publishing} disabled={!publicationEnabled || !publicationConfigured} onClick={() => void publishCalendar()}>
                    Publish now
                  </Button>
                  <Button disabled={!publicationSubscriptionUrl} icon={<Copy size={15} />} onClick={() => void copyToClipboard(publicationSubscriptionUrl, message.success, message.error)}>Copy subscription URL</Button>
                  <Button disabled={!publicationCalendarUrl} {...(publicationCalendarUrl ? { href: publicationCalendarUrl, target: '_blank', rel: 'noreferrer' } : {})} icon={<ExternalLink size={15} />}>Open hosted calendar</Button>
                </Space>
              </section>
            </div>
          </Space>
        );
      }}
    </AsyncBoundary>
  );
}

type EventAdoptionMode = 'poll' | 'group' | 'completion';

function OfficialEventsAdoptionPanel(props: {
  control: ControlValueResponse;
  config: JsonRecord;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
  const profiles = useMemo(() => eventProfiles(props.config).map(eventProfileDraftFromRecord), [props.config]);
  const [mode, setMode] = useState<EventAdoptionMode>('poll');
  const [profileId, setProfileId] = useState('');
  const [answers, setAnswers] = useState<Record<string, string>>({});
  const [pollWaMsgId, setPollWaMsgId] = useState('');
  const [subgroupChatId, setSubgroupChatId] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [result, setResult] = useState<JsonRecord | undefined>();

  useEffect(() => {
    if (!profiles.some((profile) => profile.id === profileId)) {
      setProfileId(profiles[0]?.id ?? '');
    }
  }, [profiles, profileId]);

  const selectedProfile = profiles.find((profile) => profile.id === profileId) ?? profiles[0];
  const optionsPath = props.control.descriptor.ui.builderEndpoints?.options && selectedProfile?.id
    ? withQueryParams(builderEndpoint(props.control, 'options', { scopeId: props.scopeId }), { runtimeBindingId: props.runtimeBindingId, profileId: selectedProfile.id })
    : null;
  const adoptionOptions = useOptionalPageData<JsonRecord>(optionsPath, props.refreshKey, props.onAuthLost);
  const requiresPoll = mode === 'poll';
  const requiresGroup = mode !== 'poll';
  const isCompletionMode = mode === 'completion';
  const adoptionOptionsData = adoptionOptions.data ?? {};
  const pollOptions = adoptionSelectOptions(adoptionOptionsData.pollOptions);
  const groupOptions = adoptionSelectOptions(adoptionOptionsData.groupOptions);
  const normalGroupOptions = groupOptions.filter((option) => !option.eventId);
  const completionGroupOptions = groupOptions.filter((option) => Boolean(option.eventId));
  const displayedGroupOptions = isCompletionMode ? completionGroupOptions : normalGroupOptions;
  const selectedGroup = adoptionOptionForValue(displayedGroupOptions, subgroupChatId);
  const reconciliationEventId = isCompletionMode ? selectedGroup?.eventId : undefined;
  const isReconciliation = isCompletionMode && Boolean(reconciliationEventId);
  const adoptionTemplateIssues = selectedProfile && !isCompletionMode
    ? eventAdoptionTemplateIssues(selectedProfile, answers)
    : [];
  const profileOptions = profiles.map((profile) => ({
    value: profile.id,
    label: profile.label && profile.label !== profile.id ? `${profile.label} / ${profile.id}` : profile.id
  }));

  useEffect(() => {
    if (!isCompletionMode) {
      setAnswers((current) => reconcileAdoptionAnswers(current, selectedProfile));
    }
  }, [isCompletionMode, selectedProfile]);

  const updateAnswer = (key: string, value: string) => {
    setAnswers((current) => ({ ...current, [key]: value }));
  };

  const submit = async () => {
    if (!selectedProfile) {
      message.error('Select an event profile.');
      return;
    }
    if (requiresPoll && !pollWaMsgId.trim()) {
      message.error('Select a poll.');
      return;
    }
    if (requiresGroup && !subgroupChatId.trim()) {
      message.error(isCompletionMode ? 'Select an attached adopted event.' : 'Select an event group.');
      return;
    }
    if (isCompletionMode && !reconciliationEventId) {
      message.error('The selected group does not have an exact active adopted event to complete. Refresh the options and try again.');
      return;
    }
    if (adoptionTemplateIssues.length) {
      message.error('Resolve the conditional text errors shown under Event Answers before adopting this event.');
      return;
    }
    const missing = isCompletionMode ? [] : selectedProfile.questions
      .filter((question) => question.required && !stringValue(answers[question.key]).trim())
      .map((question) => question.prompt || question.key);
    if (missing.length) {
      message.error(`Complete required answers: ${missing.join(', ')}`);
      return;
    }

    setSubmitting(true);
    try {
      // The scope fills `:scopeId` when the plugin declares the shared operation route; older endpoints ignore it.
      const payload = await api<JsonRecord>(builderEndpoint(props.control, 'adopt', { scopeId: props.scopeId }), {
        method: 'POST',
        bodyJson: {
          runtimeBindingId: props.runtimeBindingId,
          scopeId: props.scopeId,
          mode: isCompletionMode ? 'group' : mode,
          profileId: selectedProfile.id,
          locale: navigator.language || 'en',
          ...(isReconciliation ? { eventId: reconciliationEventId } : { answers }),
          ...(requiresPoll ? { pollWaMsgId: pollWaMsgId.trim() } : {}),
          ...(requiresGroup ? { subgroupChatId: subgroupChatId.trim() } : {})
        }
      });
      setResult(payload);
      if (stringValue(payload.status) === 'adopted') {
        message.success(isReconciliation ? 'Event adoption completed.' : 'Event adopted.');
        props.onChanged();
      } else {
        message.error(stringValue(payload.reason, isReconciliation ? 'Event adoption could not be completed.' : 'Event adoption failed.'));
      }
    } catch (error) {
      if (error instanceof ApiError && error.status === 401) {
        props.onAuthLost();
        return;
      }
      message.error(errorMessage(error));
    } finally {
      setSubmitting(false);
    }
  };

  return (
    <Card title={isCompletionMode ? 'Complete Event Lifecycle' : 'Adopt Existing Event'}>
      <Space direction="vertical" size="middle" className="full-width">
        <div className="page-grid two-column">
          <label className="events-field">
            <span>Adoption mode</span>
            <Select
              value={mode}
              options={[
                { value: 'poll', label: 'Poll only' },
                { value: 'group', label: 'Group only' },
                { value: 'completion', label: 'Complete lifecycle' }
              ]}
              onChange={(value) => {
                setMode(value);
                setPollWaMsgId('');
                setSubgroupChatId('');
                setResult(undefined);
              }}
            />
          </label>
          <label className="events-field">
            <span>Event profile</span>
            <Select
              value={selectedProfile?.id}
              options={profileOptions}
              onChange={(value) => {
                setProfileId(value ?? '');
                setPollWaMsgId('');
                setSubgroupChatId('');
                setResult(undefined);
              }}
            />
          </label>
        </div>

        {requiresPoll ? (
          <div className="page-grid single-column">
            <label className="events-field">
              <span>Poll</span>
              <Select
                allowClear
                showSearch
                value={pollWaMsgId || undefined}
                options={pollOptions.map(({ value, label }) => ({ value, label }))}
                optionFilterProp="label"
                placeholder="Select a poll"
                onChange={(value) => {
                  setPollWaMsgId(value ?? '');
                  setResult(undefined);
                }}
              />
            </label>
          </div>
        ) : null}

        {requiresGroup ? (
          <div className="page-grid single-column">
            <label className="events-field">
              <span>{isCompletionMode ? 'Attached adopted event' : 'Event group'}</span>
              <Select
                allowClear
                showSearch
                value={subgroupChatId || undefined}
                options={displayedGroupOptions.map(({ value, label, eventId }) => ({
                  value,
                  label: eventId ? `${label} — ${eventId}` : label
                }))}
                optionFilterProp="label"
                placeholder={isCompletionMode ? 'Select an attached event' : 'Select a child group'}
                onChange={(value) => {
                  const next = value ?? '';
                  setSubgroupChatId(next);
                  setResult(undefined);
                }}
              />
            </label>
          </div>
        ) : null}

        {adoptionOptions.error ? <Alert type="warning" showIcon message="Unable to load adoption options" description={adoptionOptions.error} /> : null}
        {asArray(adoptionOptionsData.warnings).map((warning, index) => (
          <Alert key={index} type="warning" showIcon message={stringValue(warning)} />
        ))}

        {isCompletionMode ? (
          <Alert
            type="info"
            showIcon
            message="Complete lifecycle"
            description={isReconciliation ? (
              <Space direction="vertical" size={0}>
                <Typography.Text>This child group is already attached to an active adopted event. Completion uses that event's stored answers and repairs only missing lifecycle effects.</Typography.Text>
                <Typography.Text type="secondary" copyable={{ text: reconciliationEventId ?? '' }}>Event {reconciliationEventId}</Typography.Text>
              </Space>
            ) : 'Select an attached active adopted event. No event answers are required or reconstructed for lifecycle completion.'}
          />
        ) : null}

        {selectedProfile && !isCompletionMode ? (
          <BuilderSection
            title="Event answers"
            description="Values to store on the adopted event. These answers fill event templates, calendar fields, and subgroup titles for the imported poll or group."
          >
            <div className="page-grid two-column">
              {selectedProfile.questions.map((question, questionIndex) => (
                <EventAdoptionAnswerInput
                  key={question.key}
                  profile={selectedProfile}
                  question={question}
                  questionIndex={questionIndex}
                  answers={answers}
                  value={answers[question.key] ?? ''}
                  onChange={(value) => updateAnswer(question.key, value)}
                />
              ))}
            </div>
            {adoptionTemplateIssues.length ? (
              <Alert
                type="error"
                showIcon
                message="Event answer text cannot be rendered"
                description={adoptionTemplateIssues.join(' ')}
              />
            ) : null}
          </BuilderSection>
        ) : !selectedProfile ? (
          <Empty description="No event profiles configured" />
        ) : null}

        {result ? <EventAdoptionResultSummary result={result} /> : null}

        <Space wrap>
          <Button
            type="primary"
            icon={isCompletionMode ? <RefreshCw size={15} /> : <Plus size={15} />}
            loading={submitting}
            disabled={(isCompletionMode && !isReconciliation) || adoptionTemplateIssues.length > 0}
            onClick={() => void submit()}
          >
            {isCompletionMode ? 'Complete lifecycle' : 'Adopt event'}
          </Button>
        </Space>
      </Space>
    </Card>
  );
}

function EventAdoptionAnswerInput(props: {
  profile: EventsProfileDraft;
  question: EventsQuestionDraft;
  questionIndex: number;
  answers: Record<string, string>;
  value: string;
  onChange: (value: string) => void;
}): ReactElement {
  const presentation = eventAdoptionQuestionPresentation(props.profile, props.answers, props.questionIndex);
  if (props.question.type === 'choice') {
    return (
      <label className="events-field">
        <span>{eventQuestionLabel(props.question, presentation.prompt)}</span>
        <Select
          allowClear={!props.question.required}
          value={props.value || undefined}
          options={props.question.choices.map((choice) => ({
            value: choice.id,
            label: presentation.choiceLabels.get(choice.id) || choice.id
          }))}
          onChange={(value) => props.onChange(value ?? '')}
        />
        {presentation.issues.length ? (
          <Typography.Text type="danger">{presentation.issues.join(' ')}</Typography.Text>
        ) : null}
      </label>
    );
  }
  return (
    <label className="events-field">
      <span>{eventQuestionLabel(props.question, presentation.prompt)}</span>
      <Input
        value={props.value}
        placeholder={props.question.type === 'date' ? 'YYYY-MM-DD' : props.question.type === 'time' ? 'HH:mm' : undefined}
        onChange={(event) => props.onChange(event.target.value)}
      />
      {presentation.issues.length ? (
        <Typography.Text type="danger">{presentation.issues.join(' ')}</Typography.Text>
      ) : null}
    </label>
  );
}

interface AdoptionSelectOption {
  value: string;
  label: string;
  chatId?: string | undefined;
  eventId?: string | undefined;
}

function adoptionSelectOptions(value: unknown): AdoptionSelectOption[] {
  return asArray(value)
    .map(asRecord)
    .map((option) => {
      const chatId = stringValue(option.chatId);
      const eventId = stringValue(option.eventId);
      const item: AdoptionSelectOption = {
        value: stringValue(option.value),
        label: stringValue(option.label),
        ...(chatId ? { chatId } : {}),
        ...(eventId ? { eventId } : {})
      };
      return item.value && item.label ? item : undefined;
    })
    .filter((option): option is AdoptionSelectOption => Boolean(option));
}

function adoptionOptionForValue(options: AdoptionSelectOption[], value: string): AdoptionSelectOption | undefined {
  return options.find((option) => option.value === value);
}

function EventAdoptionResultSummary(props: { result: JsonRecord }): ReactElement {
  const event = asRecord(props.result.event);
  const groupValidation = asRecord(props.result.groupValidation);
  const adopted = stringValue(props.result.status) === 'adopted';
  return (
    <Descriptions bordered size="small" column={1}>
      <Descriptions.Item label="Status">
        <StatusTag value={stringValue(props.result.status, 'unknown')} positive={['adopted']} negative={['failed']} />
      </Descriptions.Item>
      {props.result.reconciled === true ? <Descriptions.Item label="Operation">Lifecycle completed</Descriptions.Item> : null}
      {adopted ? <Descriptions.Item label="Event">{stringValue(event.groupTitle, stringValue(event.id, 'Created'))}</Descriptions.Item> : null}
      {adopted ? <Descriptions.Item label="Event ID">{stringValue(event.id)}</Descriptions.Item> : null}
      {adopted ? <Descriptions.Item label="Origin"><StatusTag value={stringValue(event.origin)} positive={['adopted_poll', 'adopted_group', 'adopted_pair']} /></Descriptions.Item> : null}
      {Object.hasOwn(props.result, 'snapshotVoteCount') ? <Descriptions.Item label="Snapshot votes">{numberValue(props.result.snapshotVoteCount)}</Descriptions.Item> : null}
      {stringValue(props.result.reason) ? <Descriptions.Item label="Reason">{stringValue(props.result.reason)}</Descriptions.Item> : null}
      {stringValue(groupValidation.chatId) ? (
        <Descriptions.Item label="Group validation">
          <Space wrap>
            <StatusTag value={groupValidation.botIsMember === true ? 'member' : 'not member'} positive={['member']} negative={['not member']} />
            <StatusTag value={groupValidation.botIsAdmin === true ? 'admin' : 'not admin'} positive={['admin']} negative={['not admin']} />
            <StatusTag value={groupValidation.canRemoveMembers === true ? 'can remove members' : 'cannot remove members'} positive={['can remove members']} negative={['cannot remove members']} />
          </Space>
        </Descriptions.Item>
      ) : null}
    </Descriptions>
  );
}

function OfficialEventsCardsPanel(props: {
  control: ControlValueResponse;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [query, setQuery] = useState('');
  const [statusVisibility, setStatusVisibility] = useState<OfficialEventStatusVisibility>({
    ...DEFAULT_OFFICIAL_EVENT_STATUS_VISIBILITY
  });
  const [sortOrder, setSortOrder] = useState<OfficialEventsSortOrder>(DEFAULT_OFFICIAL_EVENTS_SORT_ORDER);
  const [spanFilter, setSpanFilter] = useState<'all' | 'day_trip' | 'multi_day'>('all');
  const [terminatingEventId, setTerminatingEventId] = useState('');
  const [updatingCalendarEventId, setUpdatingCalendarEventId] = useState('');
  const [assigningCalendarEventId, setAssigningCalendarEventId] = useState('');
  const [replayingCalendarHintEventId, setReplayingCalendarHintEventId] = useState('');
  const [retryingCancellationCleanupEventId, setRetryingCancellationCleanupEventId] = useState('');
  // A control without the state endpoint (a metadata gap) shows no state rather than blanking the page (12-01).
  const statePath = props.scopeId && props.runtimeBindingId && props.control.descriptor.ui.builderEndpoints?.state
    ? withQueryParams(builderEndpoint(props.control, 'state', { scopeId: props.scopeId }), { runtimeBindingId: props.runtimeBindingId })
    : null;
  const state = useOptionalPageData<JsonRecord>(statePath, props.refreshKey, props.onAuthLost);
  const replayCalendarHint = (event: JsonRecord) => {
    const eventId = stringValue(event.id);
    if (!eventId || !props.scopeId || !props.runtimeBindingId) {
      return;
    }
    const title = eventDisplayTitleFromRecord(event);
    modal.confirm({
      title: 'Reissue calendar announcement',
      content: `Send the configured calendar subscription announcement for ${title}? A previously completed initial delivery will not be duplicated.`,
      okText: 'Reissue',
      onOk: async () => {
        setReplayingCalendarHintEventId(eventId);
        try {
          const result = await api<JsonRecord>(
            withQueryParams(
              builderEndpoint(props.control, 'calendarHintReplay', { scopeId: props.scopeId, eventId }),
              { runtimeBindingId: props.runtimeBindingId }
            ),
            { method: 'POST' }
          );
          const status = stringValue(result.status, 'unknown');
          if (status === 'sent') {
            message.success('Calendar announcement sent.');
          } else if (status === 'already_sent') {
            message.info('Calendar announcement was already sent; no duplicate was created.');
          } else {
            message.warning(stringValue(result.reason, `Calendar announcement returned ${status}.`));
          }
          await state.reload();
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        } finally {
          setReplayingCalendarHintEventId('');
        }
      }
    });
  };
  const terminateEvent = (event: JsonRecord) => {
    const eventId = stringValue(event.id);
    if (!eventId || !props.scopeId || !props.runtimeBindingId) {
      return;
    }
    const title = eventDisplayTitleFromRecord(event);
    let calendarDisposition: EventTerminationCalendarDisposition = 'hidden';
    let deleteAnnouncementMessages = true;
    modal.confirm({
      title: 'Terminate event',
      content: (
        <Space direction="vertical" size="middle">
          <Typography.Text>{`Terminate ${title}? Any managed event group may be dismantled.`}</Typography.Text>
          <Radio.Group
            defaultValue={calendarDisposition}
            onChange={(change) => {
              calendarDisposition = change.target.value as EventTerminationCalendarDisposition;
            }}
          >
            <Space direction="vertical" size={4}>
              <Radio value="hidden">Remove from calendar</Radio>
              <Radio value="cancelled">Show as cancelled in calendar</Radio>
            </Space>
          </Radio.Group>
          <Checkbox
            defaultChecked
            onChange={(change) => {
              deleteAnnouncementMessages = change.target.checked;
            }}
          >
            Delete event poll and announcement messages
          </Checkbox>
        </Space>
      ),
      okText: 'Terminate',
      okButtonProps: { danger: true },
      onOk: async () => {
        setTerminatingEventId(eventId);
        try {
          const result = await api<JsonRecord>(
            withQueryParams(builderEndpoint(props.control, 'terminate', { scopeId: props.scopeId, eventId }), { runtimeBindingId: props.runtimeBindingId }),
            {
              method: 'POST',
              bodyJson: {
                confirm: true,
                reason: 'manual operator-console termination',
                calendarDisposition,
                deleteAnnouncementMessages
              }
            }
          );
          const status = stringValue(result.status, 'unknown');
          if (status === 'cancelled') {
            const deletionWarning = officialEventTerminationDeletionWarning(result);
            if (deletionWarning) {
              message.warning(deletionWarning);
            } else {
              message.success('Event terminated.');
            }
          } else {
            message.warning(stringValue(result.reason, `Event termination returned ${status}.`));
          }
          await state.reload();
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        } finally {
          setTerminatingEventId('');
        }
      }
    });
  };
  const retryCancellationCleanup = async (event: JsonRecord) => {
    const eventId = stringValue(event.id);
    if (!eventId || !props.scopeId || !props.runtimeBindingId) return;
    setRetryingCancellationCleanupEventId(eventId);
    try {
      await api<JsonRecord>(
        withQueryParams(
          builderEndpoint(props.control, 'retryCancellationCleanup', { scopeId: props.scopeId, eventId }),
          { runtimeBindingId: props.runtimeBindingId }
        ),
        { method: 'POST' }
      );
      message.success('Cancellation message cleanup queued.');
      await state.reload();
      props.onChanged();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setRetryingCancellationCleanupEventId('');
    }
  };
  const setCalendarDisposition = (event: JsonRecord, calendarDisposition: EventTerminationCalendarDisposition) => {
    const eventId = stringValue(event.id);
    if (!eventId || !props.scopeId || !props.runtimeBindingId) {
      return;
    }
    const title = eventDisplayTitleFromRecord(event);
    const removing = calendarDisposition === 'hidden';
    modal.confirm({
      title: removing ? 'Remove from calendar' : 'Show cancelled in calendar',
      content: removing
        ? `Remove ${title} from the subscribed calendar feed?`
        : `Show ${title} as a cancelled event in the subscribed calendar feed?`,
      okText: removing ? 'Remove' : 'Show cancelled',
      ...(removing ? { okButtonProps: { danger: true } } : {}),
      onOk: async () => {
        setUpdatingCalendarEventId(eventId);
        try {
          await api<JsonRecord>(
            withQueryParams(builderEndpoint(props.control, 'calendarDisposition', { scopeId: props.scopeId, eventId }), { runtimeBindingId: props.runtimeBindingId }),
            {
              method: 'POST',
              bodyJson: {
                calendarDisposition,
                reason: removing ? 'operator removed cancelled event from calendar' : 'operator restored cancelled calendar entry'
              }
            }
          );
          message.success(removing ? 'Event removed from calendar.' : 'Cancelled calendar entry restored.');
          await state.reload();
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        } finally {
          setUpdatingCalendarEventId('');
        }
      }
    });
  };
  const assignCalendarOwnership = (event: JsonRecord, calendars: JsonRecord[]) => {
    const eventId = stringValue(event.id);
    if (!eventId || !props.scopeId || !props.runtimeBindingId) {
      return;
    }
    const title = eventDisplayTitleFromRecord(event);
    const configuredOptions = calendars.map((calendar) => ({
      value: stringValue(calendar.id),
      label: stringValue(calendar.label, stringValue(calendar.id))
    })).filter((option) => option.value);
    let selected = '';
    let dialog: ReturnType<typeof modal.confirm>;
    dialog = modal.confirm({
      title: 'Assign calendar ownership',
      content: (
        <Space direction="vertical" size="middle" className="full-width">
          <Alert
            type="warning"
            showIcon
            message="This is an immutable historical assignment. Choose only from verified event history."
          />
          <Typography.Text>{title}</Typography.Text>
          <Select
            className="full-width"
            placeholder="Choose a verified calendar assignment"
            options={[
              ...configuredOptions,
              { value: '__none__', label: 'No calendar (intentional)' }
            ]}
            onChange={(value) => {
              selected = value;
              dialog.update({ okButtonProps: { disabled: false } });
            }}
          />
        </Space>
      ),
      okText: 'Assign',
      okButtonProps: { disabled: true },
      onOk: async () => {
        if (!selected) {
          message.error('Choose a verified calendar assignment first.');
          return Promise.reject(new Error('Calendar ownership selection is required.'));
        }
        setAssigningCalendarEventId(eventId);
        try {
          const result = await api<JsonRecord>(
            withQueryParams(builderEndpoint(props.control, 'calendarOwnership', { scopeId: props.scopeId, eventId }), { runtimeBindingId: props.runtimeBindingId }),
            {
              method: 'POST',
              bodyJson: {
                confirm: true,
                calendarId: selected === '__none__' ? null : selected
              }
            }
          );
          const unresolvedCount = numberValue(result.unresolvedCount);
          if (unresolvedCount > 0) {
            message.warning(`Ownership saved. ${unresolvedCount} event(s) still require assignment before publication.`);
          } else {
            const publications = asArray(result.publications);
            const failedPublications = publications
              .map((publication) => asRecord(publication))
              .filter((publication) => {
                const outcome = asRecord(publication.publication);
                return Boolean(stringValue(publication.error)) || outcome.ok === false;
              });
            if (publications.length === 0) {
              message.warning('Calendar ownership saved. No enabled scoped calendars were available to rebuild.');
            } else if (failedPublications.length > 0) {
              message.error(
                `Calendar ownership saved, but ${failedPublications.length} scoped calendar rebuild(s) failed. ` +
                'Inspect publication status and retry before relying on the hosted feeds.'
              );
            } else {
              message.success('Calendar ownership saved and scoped calendars rebuilt.');
            }
          }
          await state.reload();
          props.onChanged();
        } catch (error) {
          message.error(errorMessage(error));
        } finally {
          setAssigningCalendarEventId('');
        }
      }
    });
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <div className="events-cards-toolbar">
        <div>
          <Typography.Title level={5}>Events</Typography.Title>
          <Typography.Text type="secondary">Recorded event lifecycles for this scope.</Typography.Text>
        </div>
        <Button size="small" icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh</Button>
      </div>
      <AsyncBoundary state={state}>
        {(data) => {
          const events = asArray(data.events).map(asRecord);
          const calendars = asArray(data.calendars).map(asRecord);
          const warnings = asArray(data.warnings).map((warning) => stringValue(warning)).filter(Boolean);
          const statusCounts = officialEventStatusCounts(events);
          const visibleEvents = officialEventsVisibleList(events, { query, statusVisibility, sortOrder })
            .filter((event) => spanFilter === 'all' || stringValue(event.spanKind) === spanFilter);
          const statusesSelected = officialEventStatusesSelected(statusVisibility);
          const emptyDescription = events.length === 0
            ? 'No events recorded.'
            : !statusesSelected
              ? 'No event statuses are selected.'
              : query.trim()
                ? 'No events match the current search and status filters.'
                : 'No events match the selected status filters.';
          return (
            <Space direction="vertical" size="middle" className="full-width">
              {warnings.map((warning) => <Alert key={warning} type="warning" showIcon message={warning} />)}
              <div className="events-cards-summary">
                <Statistic title="Events" value={events.length} />
                <Statistic title="Active" value={events.filter((event) => stringValue(event.eventStatus) === 'active').length} />
                <Statistic title="Completed" value={events.filter((event) => stringValue(event.eventStatus) === 'completed').length} />
                <Statistic title="Open polls" value={events.filter((event) => stringValue(event.groupLifecycleStatus) === 'poll_open').length} />
                <Statistic title="Event groups" value={events.filter((event) => stringValue(event.subgroupChatId)).length} />
              </div>
              <div className="events-list-controls">
                <Input.Search
                  allowClear
                  value={query}
                  aria-label="Search events"
                  placeholder="Search events by title, profile, place, actor, or ID"
                  onChange={(event) => setQuery(event.target.value)}
                />
                <div className="events-list-sort">
                  <Typography.Text>Sort</Typography.Text>
                  <Select<OfficialEventsSortOrder>
                    value={sortOrder}
                    aria-label="Sort events"
                    options={[
                      { value: 'starts_desc', label: 'Newest first — furthest in future' },
                      { value: 'starts_asc', label: 'Oldest first — soonest event' }
                    ]}
                    onChange={setSortOrder}
                  />
                </div>
                <div className="events-list-sort">
                  <Typography.Text>Span</Typography.Text>
                  <Select
                    value={spanFilter}
                    aria-label="Filter events by span"
                    options={[
                      { value: 'all', label: 'All event spans' },
                      { value: 'day_trip', label: 'Day trips' },
                      { value: 'multi_day', label: 'Multi-day events' }
                    ]}
                    onChange={setSpanFilter}
                  />
                </div>
              </div>
              <div className="events-status-filters" role="group" aria-label="Filter events by status">
                {OFFICIAL_EVENT_STATUS_FILTERS.map((status) => (
                  <div className="events-status-filter" key={status}>
                    <Switch
                      size="small"
                      checked={statusVisibility[status]}
                      aria-label={`Show ${OFFICIAL_EVENT_STATUS_LABELS[status]} events`}
                      onChange={(checked) => setStatusVisibility((current) => ({
                        ...current,
                        [status]: checked
                      }))}
                    />
                    <Typography.Text>{OFFICIAL_EVENT_STATUS_LABELS[status]}</Typography.Text>
                    <Typography.Text type="secondary">{statusCounts[status]}</Typography.Text>
                  </div>
                ))}
              </div>
              <Typography.Text type="secondary" className="events-list-result-count" aria-live="polite">
                {`${visibleEvents.length} of ${events.length} events shown`}
              </Typography.Text>
              {visibleEvents.length ? (
                <div className="events-card-list">
                  {visibleEvents.map((event, index) => (
                    <OfficialEventsCard
                      key={stringValue(event.id, String(index))}
                      event={event}
                      terminating={terminatingEventId === stringValue(event.id)}
                      calendarUpdating={updatingCalendarEventId === stringValue(event.id)}
                      calendarOwnershipAssigning={assigningCalendarEventId === stringValue(event.id)}
                      calendarHintReplaying={replayingCalendarHintEventId === stringValue(event.id)}
                      cancellationCleanupRetrying={retryingCancellationCleanupEventId === stringValue(event.id)}
                      onTerminate={terminateEvent}
                      onCalendarDispositionChange={setCalendarDisposition}
                      onCalendarOwnershipAssign={(candidate) => assignCalendarOwnership(candidate, calendars)}
                      onCalendarHintReplay={replayCalendarHint}
                      onCancellationCleanupRetry={retryCancellationCleanup}
                    />
                  ))}
                </div>
              ) : (
                <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={emptyDescription} />
              )}
            </Space>
          );
        }}
      </AsyncBoundary>
    </Space>
  );
}

function OfficialEventsCard(props: {
  event: JsonRecord;
  terminating: boolean;
  calendarUpdating: boolean;
  calendarOwnershipAssigning: boolean;
  calendarHintReplaying: boolean;
  cancellationCleanupRetrying: boolean;
  onTerminate: (event: JsonRecord) => void;
  onCalendarDispositionChange: (event: JsonRecord, calendarDisposition: EventTerminationCalendarDisposition) => void;
  onCalendarOwnershipAssign: (event: JsonRecord) => void;
  onCalendarHintReplay: (event: JsonRecord) => void;
  onCancellationCleanupRetry: (event: JsonRecord) => void;
}): ReactElement {
  const event = props.event;
  const id = stringValue(event.id);
  const title = eventDisplayTitleFromRecord(event);
  const subgroupChatId = stringValue(event.subgroupChatId);
  const pollWaMsgId = stringValue(event.pollWaMsgId);
  const eventStatus = stringValue(event.eventStatus, 'unknown');
  const lifecycle = stringValue(event.groupLifecycleStatus, 'unknown');
  const calendarStatus = stringValue(event.calendarStatus, 'unknown');
  const calendarId = stringValue(event.calendarId);
  const calendarOwnershipStatus = stringValue(event.calendarOwnershipStatus, 'unresolved');
  const startsAt = stringValue(event.startsAt);
  const endsAt = stringValue(event.endsAt);
  const spanKind = stringValue(event.spanKind, 'day_trip');
  const canTerminate = eventCanBeTerminated(event);
  const canReplayCalendarHint = calendarOwnershipStatus === 'assigned' && eventStatus === 'active';
  const canHideCancelledCalendarEntry = eventStatus === 'cancelled' && calendarStatus === 'cancelled';
  const canRestoreCancelledCalendarEntry = eventStatus === 'cancelled' && calendarStatus === 'hidden';
  const answers = asRecord(event.answers);
  const cancellationCleanup = asRecord(event.cancellationArtifactCleanup);
  const cancellationCleanupOutstanding = numberValue(cancellationCleanup.pending)
    + numberValue(cancellationCleanup.unconfirmed)
    + numberValue(cancellationCleanup.rejected)
    + numberValue(cancellationCleanup.failed);
  return (
    <article className="resource-list-item events-event-card">
      <div className="resource-list-heading">
        <div className="resource-list-title">
          <Typography.Text strong>{title}</Typography.Text>
          <Typography.Text type="secondary" copyable={id ? { text: id } : false}>{id || 'No event ID'}</Typography.Text>
        </div>
        <Space size={[6, 6]} wrap className="tag-list">
          <EventStatusTag value={eventStatus} />
          <StatusTag value={lifecycle} positive={['poll_open', 'poll_closed', 'cleaned']} negative={['cleanup_failed', 'missed']} />
          <Tag>{calendarStatus}</Tag>
          <Tag color={spanKind === 'multi_day' ? 'purple' : 'blue'}>{spanKind === 'multi_day' ? 'Multi-day' : 'Day trip'}</Tag>
          <StatusTag
            value={calendarOwnershipStatus}
            positive={['assigned', 'none']}
            negative={['unresolved']}
          />
          {calendarOwnershipStatus === 'unresolved' ? (
            <Tooltip title="Assign verified historical calendar ownership">
              <Button
                size="small"
                icon={<Settings size={15} />}
                loading={props.calendarOwnershipAssigning}
                aria-label={`Assign calendar ownership for ${title}`}
                onClick={() => props.onCalendarOwnershipAssign(event)}
              >
                Assign calendar
              </Button>
            </Tooltip>
          ) : null}
          {eventStatus === 'cancelled' && cancellationCleanupOutstanding > 0 ? (
            <Tooltip title="Retry the same durable cancellation cleanup workflow">
              <Button
                size="small"
                icon={<RefreshCw size={15} />}
                loading={props.cancellationCleanupRetrying}
                aria-label={`Retry cancellation cleanup for ${title}`}
                onClick={() => props.onCancellationCleanupRetry(event)}
              >
                Retry cleanup
              </Button>
            </Tooltip>
          ) : null}
          <Tooltip title={canReplayCalendarHint ? 'Reissue the calendar subscription announcement' : 'Calendar announcements require an assigned active event'}>
            <Button
              size="small"
              icon={<Play size={15} />}
              disabled={!canReplayCalendarHint}
              loading={props.calendarHintReplaying}
              aria-label={`Reissue calendar announcement for ${title}`}
              onClick={() => props.onCalendarHintReplay(event)}
            >
              Reissue calendar hint
            </Button>
          </Tooltip>
          <Tooltip title={canTerminate ? 'Terminate event' : 'Only active event lifecycles can be terminated'}>
            <Button
              danger
              size="small"
              icon={<Trash2 size={15} />}
              disabled={!canTerminate}
              loading={props.terminating}
              aria-label={`Terminate ${title}`}
              onClick={() => props.onTerminate(event)}
            >
              Terminate
            </Button>
          </Tooltip>
          {canHideCancelledCalendarEntry || canRestoreCancelledCalendarEntry ? (
            <Tooltip title={canHideCancelledCalendarEntry ? 'Remove from subscribed calendar feed' : 'Show as cancelled in subscribed calendar feed'}>
              <Button
                size="small"
                icon={canHideCancelledCalendarEntry ? <EyeOff size={15} /> : <Eye size={15} />}
                loading={props.calendarUpdating}
                aria-label={`${canHideCancelledCalendarEntry ? 'Remove from calendar' : 'Show cancelled in calendar'} ${title}`}
                onClick={() => props.onCalendarDispositionChange(event, canHideCancelledCalendarEntry ? 'hidden' : 'cancelled')}
              >
                {canHideCancelledCalendarEntry ? 'Remove from calendar' : 'Show cancelled'}
              </Button>
            </Tooltip>
          ) : null}
        </Space>
      </div>
      <dl className="resource-list-fields events-event-card-fields">
        <div className="resource-list-field"><dt>Profile</dt><dd>{stringValue(event.profileLabel, stringValue(event.profileId, 'Unknown'))}</dd></div>
        <div className="resource-list-field"><dt>Calendar</dt><dd>{calendarOwnershipStatus === 'none' ? 'None' : calendarId || 'Requires assignment'}</dd></div>
        <div className="resource-list-field"><dt>Starts</dt><dd>{formatEventTimestamp(startsAt, stringValue(event.timezone))}</dd></div>
        <div className="resource-list-field"><dt>Ends</dt><dd>{formatEventTimestamp(endsAt, stringValue(event.timezone))}</dd></div>
        <div className="resource-list-field"><dt>Place</dt><dd>{stringValue(event.place, 'None')}</dd></div>
        {Object.entries(answers).map(([key, value]) => (
          <div className="resource-list-field" key={key}><dt>{key}</dt><dd>{stringValue(value, 'None')}</dd></div>
        ))}
        <div className="resource-list-field"><dt>Creator</dt><dd>{stringValue(event.actorLabel, stringValue(event.actorWid, 'Unknown'))}</dd></div>
        <div className="resource-list-field"><dt>Votes</dt><dd>{numberValue(event.voteCount)} total / {numberValue(event.attendanceCount)} attending</dd></div>
        <div className="resource-list-field"><dt>Poll</dt><dd>{stringValue(event.pollQuestion, pollWaMsgId || 'None')}</dd></div>
        <div className="resource-list-field"><dt>Event group</dt><dd>{stringValue(event.subgroupTitle, subgroupChatId || 'None')}</dd></div>
        <div className="resource-list-field"><dt>Updated</dt><dd>{formatEventTimestamp(stringValue(event.updatedAt), '')}</dd></div>
        <div className="resource-list-field"><dt>Origin</dt><dd>{stringValue(event.origin, 'unknown')}</dd></div>
        <div className="resource-list-field">
          <dt>Cancellation messages</dt>
          <dd>{`pending ${numberValue(cancellationCleanup.pending)} · confirmed ${numberValue(cancellationCleanup.confirmed)} · unconfirmed ${numberValue(cancellationCleanup.unconfirmed)} · rejected ${numberValue(cancellationCleanup.rejected)} · failed ${numberValue(cancellationCleanup.failed)}`}</dd>
        </div>
      </dl>
      {subgroupChatId || pollWaMsgId ? (
        <Space size={[8, 4]} wrap className="events-event-references">
          {subgroupChatId ? <Typography.Text type="secondary" copyable={{ text: subgroupChatId }}>Group {subgroupChatId}</Typography.Text> : null}
          {pollWaMsgId ? <Typography.Text type="secondary" copyable={{ text: pollWaMsgId }}>Poll {pollWaMsgId}</Typography.Text> : null}
        </Space>
      ) : null}
      {stringValue(event.error) ? <Typography.Text type="danger">{stringValue(event.error)}</Typography.Text> : null}
      {stringValue(event.cancelReason) ? <Typography.Text type="secondary">Cancelled: {stringValue(event.cancelReason)}</Typography.Text> : null}
    </article>
  );
}

function eventDisplayTitleFromRecord(event: JsonRecord): string {
  return stringValue(event.title, stringValue(event.groupTitle, stringValue(event.pollQuestion, stringValue(event.id, 'Event'))));
}

function eventCanBeTerminated(event: JsonRecord): boolean {
  const eventStatus = stringValue(event.eventStatus);
  const lifecycle = stringValue(event.groupLifecycleStatus);
  return eventStatus === 'active' && ['poll_open', 'poll_closed', 'cleanup_failed'].includes(lifecycle);
}

function EventStatusTag(props: { value: string }): ReactElement {
  const colors: Record<string, string> = {
    active: 'blue',
    completed: 'green',
    cancelled: 'gold',
    failed: 'red'
  };
  return <Tag color={colors[props.value] ?? 'default'}>{props.value}</Tag>;
}

function formatEventTimestamp(value: string, timezone: string): string {
  if (!value) {
    return 'Unknown';
  }
  const date = new Date(value);
  if (Number.isNaN(date.getTime())) {
    return value;
  }
  const formatted = date.toLocaleString(undefined, {
    year: 'numeric',
    month: 'short',
    day: '2-digit',
    hour: '2-digit',
    minute: '2-digit'
  });
  return timezone ? `${formatted} ${timezone}` : formatted;
}

function SendGroupHistoryPreparePanel(props: {
  control: ControlValueResponse;
  config: JsonRecord;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onConfigSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement {
  const { message, modal } = App.useApp();
  const [selectedChatIds, setSelectedChatIds] = useState<string[]>([]);
  const [enabled, setEnabled] = useState(() => props.config.enabled === true);
  const [formats, setFormats] = useState<string[]>(() => sendGroupHistoryFormats(props.config.formats));
  const [introText, setIntroText] = useState(() => stringValue(props.config.introText, 'Here is the archived history for this group.'));
  const [exemptGroupChatIds, setExemptGroupChatIds] = useState<string[]>(() => configStringArray(props.config.exemptGroupChatIds));
  const [historyDays, setHistoryDays] = useState<number | null>(() => configPositiveNumberOrNull(props.config.historyDays));
  const [limit, setLimit] = useState(500);
  const [since, setSince] = useState('');
  const [until, setUntil] = useState('');
  const [savingSettings, setSavingSettings] = useState(false);
  const [ensuring, setEnsuring] = useState(false);
  const [replaying, setReplaying] = useState(false);
  const [groupStatusOpen, setGroupStatusOpen] = useState(false);
  const [groupSearch, setGroupSearch] = useState('');
  const [preflightResults, setPreflightResults] = useState<Record<string, JsonRecord[]>>({});
  const [preflightLoadingChatId, setPreflightLoadingChatId] = useState('');
  const preflightRevision = useRef(0);
  // A control without the state endpoint (a metadata gap) shows no state rather than blanking the page (12-01).
  const statePath = props.scopeId && props.runtimeBindingId && props.control.descriptor.ui.builderEndpoints?.state
    ? withQueryParams(builderEndpoint(props.control, 'state', { scopeId: props.scopeId }), { runtimeBindingId: props.runtimeBindingId })
    : null;
  const state = useOptionalPageData<JsonRecord>(statePath, props.refreshKey, props.onAuthLost);
  const groups = useMemo(() => asArray(state.data?.groups).map(asRecord), [state.data]);
  const filteredGroups = useMemo(
    () => sendGroupHistoryFilteredGroups(groups, groupSearch),
    [groups, groupSearch]
  );
  const exemptGroupOptions = useMemo(() => sendGroupHistoryGroupOptions(groups, exemptGroupChatIds), [groups, exemptGroupChatIds]);
  const historySelectionOptions = useMemo(() => sendGroupHistoryGroupOptions(groups, selectedChatIds), [groups, selectedChatIds]);
  const templateVariables = props.control.descriptor.ui.templateVariables ?? SEND_GROUP_HISTORY_DISPLAY_TEMPLATE_VARIABLES;
  const conditionVariables = props.control.descriptor.ui.templateConditionVariables ?? SEND_GROUP_HISTORY_CONDITION_VARIABLES;
  const introTextPreview = renderSendGroupHistoryIntroPreview(introText, groups, templateVariables, conditionVariables);

  useEffect(() => {
    const available = new Set(groups.map((group) => stringValue(group.chatId)).filter(Boolean));
    setSelectedChatIds((current) => current.filter((chatId) => available.has(chatId)));
  }, [groups]);

  useEffect(() => {
    setEnabled(props.config.enabled === true);
    setFormats(sendGroupHistoryFormats(props.config.formats));
    setIntroText(stringValue(props.config.introText, 'Here is the archived history for this group.'));
    setExemptGroupChatIds(configStringArray(props.config.exemptGroupChatIds));
    setHistoryDays(configPositiveNumberOrNull(props.config.historyDays));
  }, [props.config.enabled, props.config.formats, props.config.introText, props.config.exemptGroupChatIds, props.config.historyDays]);

  useEffect(() => {
    preflightRevision.current += 1;
    setPreflightResults({});
  }, [props.config.formats, props.config.historyDays, props.runtimeBindingId, props.scopeId]);

  const allChatIds = groups.map((group) => stringValue(group.chatId)).filter(Boolean);
  const policy = asRecord(state.data?.archivePolicy);
  const policyActive = policy.active === true;
  const ensureArchivePolicy = props.config.ensureArchivePolicy !== false;

  const saveSettings = async (patch: JsonRecord, successMessage: string) => {
    setSavingSettings(true);
    try {
      await props.onConfigSaved({ ...props.config, ...patch }, successMessage);
    } catch {
      // The parent save path already reports the API error; keep this local optimistic draft from becoming an unhandled rejection.
    } finally {
      setSavingSettings(false);
    }
  };

  const saveEnabled = (nextEnabled: boolean) => {
    setEnabled(nextEnabled);
    void saveSettings({ enabled: nextEnabled }, nextEnabled ? 'History delivery enabled.' : 'History delivery disabled.');
  };

  const saveIntroText = (nextText: string) => {
    setIntroText(nextText);
    void saveSettings({ introText: nextText }, 'Archive caption saved.');
  };

  const saveFormats = (nextFormats: string[]) => {
    const selectedFormats = uniqueStrings(nextFormats).filter((format) => SEND_GROUP_HISTORY_FORMAT_VALUES.has(format));
    if (selectedFormats.length === 0) {
      message.error('Select at least one archive format.');
      setFormats(sendGroupHistoryFormats(props.config.formats));
      return;
    }
    setFormats(selectedFormats);
    preflightRevision.current += 1;
    setPreflightResults({});
    void saveSettings({ formats: selectedFormats }, 'Archive formats saved.');
  };

  const saveExemptGroups = (nextChatIds: string[]) => {
    const uniqueChatIds = uniqueStrings(nextChatIds.map((chatId) => chatId.trim()).filter(Boolean));
    setExemptGroupChatIds(uniqueChatIds);
    void saveSettings({ exemptGroupChatIds: uniqueChatIds }, 'Exempt groups saved.');
  };

  const saveHistoryDays = (value: number | string | null) => {
    const nextHistoryDays = typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
    setHistoryDays(nextHistoryDays);
    preflightRevision.current += 1;
    setPreflightResults({});
    void saveSettings({ historyDays: nextHistoryDays }, 'History window saved.');
  };

  const checkSizes = async (chatId: string) => {
    const requestRevision = preflightRevision.current;
    setPreflightLoadingChatId(chatId);
    try {
      const result = await api<JsonRecord>(builderEndpoint(props.control, 'preflight', { scopeId: props.scopeId }), {
        method: 'POST',
        bodyJson: {
          runtimeBindingId: props.runtimeBindingId,
          chatId,
          formats,
          historyDays
        }
      });
      if (preflightRevision.current === requestRevision) {
        setPreflightResults((current) => ({
          ...current,
          [chatId]: asArray(result.results).map(asRecord)
        }));
      }
    } catch (error) {
      if (preflightRevision.current === requestRevision) {
        message.error(errorMessage(error));
      }
    } finally {
      setPreflightLoadingChatId('');
    }
  };

  const ensurePolicy = async () => {
    setEnsuring(true);
    try {
      const result = await api<JsonRecord>(builderEndpoint(props.control, 'ensurePolicy', { scopeId: props.scopeId }), {
        method: 'POST',
        bodyJson: {
          runtimeBindingId: props.runtimeBindingId,
          scopeId: props.scopeId
        }
      });
      message.success(result.changed === true ? 'Archive policy updated.' : 'Archive policy already active.');
      props.onChanged();
      state.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setEnsuring(false);
    }
  };

  const replay = () => {
    if (selectedChatIds.length === 0) {
      return;
    }
    modal.confirm({
      title: 'Fetch history',
      content: `Fetch existing WhatsApp messages for ${selectedChatIds.length} selected managed group${selectedChatIds.length === 1 ? '' : 's'}?`,
      okButtonProps: { danger: true },
      onOk: async () => {
        setReplaying(true);
        try {
          await api<JsonRecord>(builderEndpoint(props.control, 'replay'), {
            method: 'POST',
            bodyJson: {
              confirm: true,
              runtimeBindingId: props.runtimeBindingId,
              chatIds: selectedChatIds,
              limit,
              ...(since ? { since } : {}),
              ...(until ? { until } : {})
            }
          });
          message.success('History fetch completed.');
          state.reload();
        } catch (error) {
          message.error(errorMessage(error));
          throw error;
        } finally {
          setReplaying(false);
        }
      }
    });
  };

  const saveSelectedHistoryGroups = (nextChatIds: string[]) => {
    setSelectedChatIds(uniqueStrings(nextChatIds.map((chatId) => chatId.trim()).filter((chatId) => allChatIds.includes(chatId))));
  };

  return (
    <Card title="Prepare history" extra={<StatusTag value={policyActive ? 'archive policy active' : 'archive policy inactive'} positive={['archive policy active']} />}>
      <AsyncBoundary state={state}>
        {(data) => {
          const warnings = asArray(data.warnings).map((warning) => stringValue(warning)).filter(Boolean);
          const maxDocumentBytes = numberValue(data.maxDocumentBytes);
          return (
            <Space direction="vertical" size="middle" className="full-width">
              {warnings.map((warning) => <Alert key={warning} type="warning" showIcon message={warning} />)}
              <Alert
                type="info"
                showIcon
                message={`Outbound archive documents are limited to ${formatSendGroupHistoryBytes(maxDocumentBytes)} each.`}
                description="Use Check sizes for a group to render only its configured formats. Oversized or failed formats are omitted independently during delivery."
              />
              <BuilderSection
                title="Delivery settings"
                description="Controls whether group history delivery is enabled, which archive formats and caption are sent, which groups are exempt, and how many days of history are included."
              >
                <Checkbox checked={enabled} disabled={savingSettings} onChange={(event) => saveEnabled(event.target.checked)}>
                  Enabled
                </Checkbox>
                <BuilderItemList>
                  <BuilderItemCard>
                    <BuilderTokenTemplateInput
                      label="Archive caption"
                      mentionSupport
                      value={introText}
                      variables={templateVariables}
                      conditionVariables={conditionVariables}
                      templateActivation="when-condition-used"
                      emptyResult="suppress"
                      preview={introTextPreview}
                      multiline
                      onChange={setIntroText}
                      onCommit={saveIntroText}
                    />
                  </BuilderItemCard>
                </BuilderItemList>
                <div className="page-grid two-column">
                  <label className="events-field">
                    <span>Archive formats</span>
                    <StringListInput
                      mode="multiple"
                      className="full-width"
                      disabled={savingSettings}
                      placeholder="Select archive formats"
                      value={formats}
                      options={SEND_GROUP_HISTORY_FORMAT_OPTIONS}
                      onChange={saveFormats}
                    />
                    <Typography.Text type="secondary">The caption and any omission notice are attached to the first successfully prepared, within-limit document.</Typography.Text>
                  </label>
                  <label className="events-field">
                    <span>Exempt groups</span>
                    <StringListInput
                      mode="multiple"
                      allowClear
                      className="full-width"
                      disabled={savingSettings || !exemptGroupOptions.length}
                      placeholder="Select managed groups"
                      value={exemptGroupChatIds}
                      options={exemptGroupOptions}
                      optionFilterProp="searchText"
                      popupMatchSelectWidth={360}
                      maxTagCount="responsive"
                      onChange={saveExemptGroups}
                    />
                  </label>
                  <label className="events-field">
                    <span>History days</span>
                    <InputNumber
                      min={1}
                      max={3650}
                      value={historyDays}
                      disabled={savingSettings}
                      placeholder="All available"
                      className="full-width"
                      addonAfter="days"
                      onChange={saveHistoryDays}
                    />
                    <Typography.Text type="secondary">Leave blank to send entire history.</Typography.Text>
                  </label>
                </div>
              </BuilderSection>
              <div className="archive-replay-summary">
                <Statistic title="Groups" value={groups.length} />
                <Statistic title="Archived" value={groups.reduce((sum, group) => sum + numberValue(group.archivedMessageCount), 0)} />
                <Statistic title="Not sendable" value={groups.filter((group) => group.empty === true).length} />
              </div>
              <Descriptions bordered size="small" column={1}>
                <Descriptions.Item label="Policy source">{stringValue(policy.source, 'inactive')}</Descriptions.Item>
                <Descriptions.Item label="Retention">{policy.retentionDays ? `${policy.retentionDays} days` : 'Indefinite'}</Descriptions.Item>
                <Descriptions.Item label="Ensure archive policy"><StatusTag value={ensureArchivePolicy ? 'enabled' : 'disabled'} positive={['enabled']} /></Descriptions.Item>
              </Descriptions>
              <Space wrap className="operator-toolbar">
                <Button size="small" icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh</Button>
                <Button size="small" icon={<Settings size={15} />} loading={ensuring} onClick={() => void ensurePolicy()}>Ensure archive policy</Button>
                <Button size="small" icon={<Eye size={15} />} disabled={!groups.length} onClick={() => setGroupStatusOpen(true)}>View group status</Button>
                <StringListInput
                  mode="multiple"
                  allowClear
                  className="send-history-group-select"
                  disabled={!historySelectionOptions.length}
                  placeholder="Select groups to fetch"
                  value={selectedChatIds}
                  options={historySelectionOptions}
                  optionFilterProp="searchText"
                  popupMatchSelectWidth={360}
                  maxTagCount="responsive"
                  onChange={saveSelectedHistoryGroups}
                />
                <InputNumber min={1} max={5000} value={limit} onChange={(value) => setLimit(typeof value === 'number' ? value : 500)} addonAfter="messages" />
                <DatePicker.RangePicker
                  showTime
                  onChange={(dates) => {
                    setSince(dates?.[0]?.toDate().toISOString() ?? '');
                    setUntil(dates?.[1]?.toDate().toISOString() ?? '');
                  }}
                />
                <Button type="primary" icon={<History size={15} />} loading={replaying} disabled={!selectedChatIds.length} onClick={replay}>
                  Fetch history
                </Button>
              </Space>
              {props.control.descriptor.ui.builderEndpoints?.send && <CourierManualSend
                key={statePath} groups={sendGroupHistoryGroupOptions(groups, [])} endpoint={withQueryParams(
                  builderEndpoint(props.control, 'send', { scopeId: props.scopeId }), { runtimeBindingId: props.runtimeBindingId })} />}
              <Drawer
                title={`Managed group status (${groups.length})`}
                open={groupStatusOpen}
                onClose={() => setGroupStatusOpen(false)}
                width={920}
                extra={<Button size="small" icon={<RefreshCw size={15} />} onClick={state.reload}>Refresh</Button>}
              >
                <Space direction="vertical" size="middle" className="full-width">
                  <Input
                    allowClear
                    prefix={<Search size={15} />}
                    placeholder="Search groups by name or chat ID"
                    value={groupSearch}
                    onChange={(event) => setGroupSearch(event.target.value)}
                  />
                  <SendGroupHistoryGroupStatusList
                    groups={filteredGroups}
                    preflightResults={preflightResults}
                    preflightLoadingChatId={preflightLoadingChatId}
                    maxDocumentBytes={maxDocumentBytes}
                    onCheckSizes={(chatId) => void checkSizes(chatId)}
                  />
                </Space>
              </Drawer>
            </Space>
          );
        }}
      </AsyncBoundary>
    </Card>
  );
}

function SendGroupHistoryGroupStatusList(props: {
  groups: JsonRecord[];
  preflightResults: Record<string, JsonRecord[]>;
  preflightLoadingChatId: string;
  maxDocumentBytes: number;
  onCheckSizes(chatId: string): void;
}): ReactElement {
  if (!props.groups.length) {
    return <Empty description="No managed groups found." />;
  }

  return (
    <div className="resource-list">
      {props.groups.map((group) => {
        const chatId = stringValue(group.chatId);
        const results = props.preflightResults[chatId] ?? [];
        return (
          <article className="resource-list-item" key={chatId}>
            <div className="resource-list-heading">
              <div className="resource-list-title">
                <Typography.Text strong>{stringValue(group.displayName, chatId)}</Typography.Text>
                <Typography.Text type="secondary">{chatId}</Typography.Text>
              </div>
              <Space size={[6, 6]} wrap>
                {group.empty === true ? <Tag color="warning">not sendable</Tag> : <Tag color="success">ready</Tag>}
                {group.inheritedFromCommunity === true ? <Tag>inherited</Tag> : null}
              </Space>
            </div>
            <dl className="resource-list-fields">
              <div className="resource-list-field"><dt>Sendable</dt><dd>{numberValue(group.deliveryMessageCount ?? group.archivedMessageCount)}</dd></div>
              <div className="resource-list-field"><dt>First</dt><dd>{stringValue(group.firstMessageAt, 'None')}</dd></div>
              <div className="resource-list-field"><dt>Last</dt><dd>{stringValue(group.lastMessageAt, 'None')}</dd></div>
            </dl>
            <Space direction="vertical" size="small" className="full-width">
              <Button
                size="small"
                icon={<Search size={15} />}
                loading={props.preflightLoadingChatId === chatId}
                disabled={Boolean(props.preflightLoadingChatId) && props.preflightLoadingChatId !== chatId}
                aria-label={`Check archive sizes for ${stringValue(group.displayName, chatId)}`}
                onClick={() => props.onCheckSizes(chatId)}
              >
                Check sizes
              </Button>
              {results.map((result) => (
                <SendGroupHistoryPreflightResult
                  key={`${chatId}:${stringValue(result.format)}`}
                  result={result}
                  maxDocumentBytes={props.maxDocumentBytes}
                />
              ))}
            </Space>
          </article>
        );
      })}
    </div>
  );
}

function SendGroupHistoryPreflightResult(props: {
  result: JsonRecord;
  maxDocumentBytes: number;
}): ReactElement {
  const status = stringValue(props.result.status, 'failed');
  const format = stringValue(props.result.format).toUpperCase();
  const sizeBytes = numberOrNull(props.result.sizeBytes);
  const aggregateBytes = numberOrNull(props.result.aggregateBytes) ?? sizeBytes;
  const maxBytes = numberValue(props.result.maxBytes, props.maxDocumentBytes);
  const coverage = asRecord(props.result.coverage);
  const completeness = stringValue(coverage.completeness);
  const includedMessages = numberOrNull(coverage.includedMessageCount);
  const totalMessages = numberOrNull(coverage.totalMessageCount);
  const omittedMessages = numberOrNull(coverage.omittedMessageCount);
  const size = aggregateBytes === null ? '' : ` · ${formatSendGroupHistoryBytes(aggregateBytes)}`;
  const detail = status === 'too_large'
    ? `exceeds ${formatSendGroupHistoryBytes(maxBytes)}`
    : status === 'ready'
      ? completeness === 'partial'
        ? `ready · newest ${includedMessages ?? 0} of ${totalMessages ?? 0} messages included · ${omittedMessages ?? 0} older omitted`
        : 'ready'
      : stringValue(props.result.reason, 'failed');
  return (
    <Alert
      type={status === 'ready' ? completeness === 'partial' ? 'warning' : 'success' : status === 'too_large' ? 'warning' : 'error'}
      showIcon
      message={`${format}${size} · ${detail}`}
    />
  );
}

function builderEndpoint(control: ControlValueResponse, key: string, params: Record<string, string> = {}): string {
  const template = control.descriptor.ui.builderEndpoints?.[key];
  if (!template) {
    throw new Error(`Builder endpoint ${key} is not configured for ${control.descriptor.id}.`);
  }
  return Object.entries(params).reduce(
    (current, [name, value]) => current.replaceAll(`:${name}`, encodeURIComponent(value)),
    template
  );
}

function OfficialEventsCalendarBuilder(props: OperatorControlBuilderProps): ReactElement {
  const { message } = App.useApp();
  const initial = eventCalendarDrafts(asRecord(resolveSourceTextTree(props.config)));
  const [rows, setRows] = useState(initial);
  const [selectedId, setSelectedId] = useState(initial[0]?.id ?? '');
  const textContext = useContext(ConfiguredTextContext);
  useEffect(() => {
    const target = configuredTextTarget(textContext?.target);
    if (target?.[0] === 'calendars' && typeof target[1] === 'number') {
      const calendar = rows[target[1]]; if (calendar) setSelectedId(calendar.id);
    }
  }, [textContext?.target]);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const selected = rows.find(row => row.id === selectedId) ?? rows[0];
  const update = (patch: Partial<EventCalendarDraft>) => setRows(current => current.map(row => row.id === selected?.id ? { ...row, ...patch } : row));
  const saveRows = async (nextRows: EventCalendarDraft[]) => {
    setSaving(true);
    try {
      await props.onConfigSaved(asRecord(preserveLocalizedTextTree({ ...props.config, calendars: nextRows.map(eventCalendarRecordFromDraft) }, props.config)), '', { reloadControls: false, changedConfigPaths: ['calendars'] });
      setError('');
    } catch (reason) { setError(errorMessage(reason)); throw reason; }
    finally { setSaving(false); }
  };
  const save = async (patch: Partial<EventCalendarDraft> = {}) => {
    const next = rows.map(row => row.id === selected?.id ? { ...row, ...patch } : row);
    setRows(next); await saveRows(next);
  };
  return <Space direction="vertical" size="large" className="full-width">
    <Space wrap>
      <Select aria-label="Calendar" showSearch optionFilterProp="label" value={selected?.id ?? ''} style={{ minWidth: 280 }} onChange={(value: string) => setSelectedId(value)}
        options={rows.map(row => ({ value: row.id, label: `${row.label} · ${row.id}` }))} />
      <Button icon={<Plus size={15} />} onClick={() => {
        const row = defaultEventCalendarDraft(uniqueCalendarId(rows, 'calendar'), 'Calendar');
        const next = [...rows, row]; setRows(next); setSelectedId(row.id); void saveRows(next).catch(reason => message.error(errorMessage(reason)));
      }}>Add calendar</Button>
    </Space>
    {selected ? <>
      <Checkbox checked={selected.enabled} onChange={event => void save({ enabled: event.target.checked }).catch(() => {})}>Enabled</Checkbox>
      <ConfiguredTextPath path={['calendars', rows.findIndex(row => row.id === selected.id)]}>
      <BuilderTokenTemplateInput label="Calendar name" textPath={['label']} value={selected.label} variables={[]} templateDialect="token-substitution-v1"
        onChange={label => update({ label })} onCommit={label => void save({ label }).catch(() => {})} />
      </ConfiguredTextPath>
      <label className="events-field"><span>Directory</span><Input value={selected.directory} onChange={event => update({ directory: event.target.value })} onBlur={() => void save().catch(() => {})} /></label>
      <ConfiguredTextPath path={['calendars', rows.findIndex(row => row.id === selected.id)]}><EventsProfileCalendarSubscription control={props.control} calendar={selected}
        scopeId={builderContextValue(props.context, 'scopeId')} calendarId={selected.id} runtimeBindingId={builderContextValue(props.context, 'runtimeBindingId')}
        refreshKey={props.refreshKey} savingCalendar={saving} onAuthLost={props.onAuthLost} onCalendarChanged={update} onCalendarSaved={save} /></ConfiguredTextPath>
    </> : null}
    {error ? <Alert type="error" message="Calendar draft kept" description={error} action={<Button onClick={() => void save().catch(() => {})}>Retry</Button>} /> : null}
  </Space>;
}

function OfficialEventsProfileBuilder(props: {
  control: ControlValueResponse;
  config: JsonRecord;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  onSaved: (nextConfig: JsonRecord, successMessage?: string, options?: OperatorControlBuilderSaveOptions) => void | Promise<void>;
}): ReactElement {
  const { message, modal } = App.useApp();
  const linkVariables = props.control.descriptor.ui.templateVariables ?? [];
  const builderRootRef = useRef<HTMLDivElement | null>(null);
  const [profiles, setProfiles] = useState<JsonRecord[]>(() => eventProfiles(props.config));
  const [calendars, setCalendars] = useState<EventCalendarDraft[]>(() => eventCalendarDrafts(props.config));
  const [savingCalendar, setSavingCalendar] = useState(false);
  const [savingProfile, setSavingProfile] = useState(false);
  const [profileSaveError, setProfileSaveError] = useState('');
  const [calendarSaveError, setCalendarSaveError] = useState('');
  const [selectedId, setSelectedId] = useState('');
  const textContext = useContext(ConfiguredTextContext);
  useEffect(() => {
    const target = configuredTextTarget(textContext?.target);
    if (target?.[0] === 'eventProfiles' && typeof target[1] === 'number') {
      const profile = profiles[target[1]]; if (profile?.id) setSelectedId(String(profile.id));
    }
  }, [textContext?.target]);

  const [builderFocused, setBuilderFocused] = useState(false);
  const selected = profiles.find((profile) => stringValue(profile.id) === selectedId) ?? profiles[0] ?? defaultEventProfile('event');
  const selectedProfileId = stringValue(selected.id, 'event');
  const [draft, setDraft] = useState<EventsProfileDraft>(() => eventProfileDraftFromRecord(selected));
  const draftRef = useRef(draft);
  const calendarsRef = useRef(calendars);
  const profileBaselineJson = useRef('');
  const profileBaselineId = useRef(selectedProfileId);
  const profileSaveSequence = useRef(0);
  const calendarBaselineJson = useRef('');
  const calendarSaveSequence = useRef(0);
  const calendarSaveQueue = useRef(createLatestAsyncQueue<EventCalendarSaveRequest, boolean>());
  const profileSaveQueue = useRef(createLatestAsyncQueue<EventsProfileSaveRequest, boolean>());
  const profileStructuralMutation = useRef(createStructuralMutationBarrier(profileSaveQueue.current));
  const profileAutosaveTimer = useRef<number | undefined>(undefined);
  const selectedProfileJson = useMemo(() => JSON.stringify(selected), [selected]);
  const calendarIdSet = useMemo(() => new Set(calendars.map((calendar) => calendar.id)), [calendars]);
  const serializeProfileDraft = useCallback(
    (candidate: EventsProfileDraft) => JSON.stringify(eventProfileRecordFromDraft(candidate, calendarIdSet)),
    [calendarIdSet]
  );
  const serializeCalendarDrafts = useCallback(
    (candidate: EventCalendarDraft[]) => JSON.stringify(candidate.map(eventCalendarRecordFromDraft)),
    []
  );
  const optionsPath = props.control.descriptor.ui.builderEndpoints?.options
    ? withQueryParams(builderEndpoint(props.control, 'options', { scopeId: props.scopeId }), { runtimeBindingId: props.runtimeBindingId })
    : null;
  const profileOptions = useOptionalPageData<JsonRecord>(optionsPath, props.refreshKey, props.onAuthLost);
  const builderHasFocus = useCallback(() => {
    const active = document.activeElement;
    return active instanceof HTMLElement && Boolean(builderRootRef.current?.contains(active));
  }, []);
  const profileDraftHasLocalChanges = useCallback(() => {
    if (!profileBaselineJson.current) {
      return false;
    }
    try {
      return serializeProfileDraft(draftRef.current) !== profileBaselineJson.current;
    } catch {
      return true;
    }
  }, [serializeProfileDraft]);
  const calendarDraftHasLocalChanges = useCallback(() => {
    if (!calendarBaselineJson.current) {
      return false;
    }
    try {
      return serializeCalendarDrafts(calendarsRef.current) !== calendarBaselineJson.current;
    } catch {
      return true;
    }
  }, [serializeCalendarDrafts]);
  const builderDirty = profileDraftHasLocalChanges() || calendarDraftHasLocalChanges();

  useOperatorDraftActivity({
    focused: builderFocused,
    dirty: builderDirty,
    saving: savingCalendar || calendarSaveQueue.current.isRunning() || savingProfile || profileSaveQueue.current.isRunning()
  });

  useEffect(() => {
    draftRef.current = draft;
  }, [draft]);

  useEffect(() => {
    calendarsRef.current = calendars;
  }, [calendars]);

  useEffect(() => {
    if (builderHasFocus() || profileDraftHasLocalChanges()) {
      return;
    }
    setProfiles(eventProfiles(props.config));
  }, [builderHasFocus, profileDraftHasLocalChanges, props.config]);

  useEffect(() => {
    if (!profiles.some((profile) => stringValue(profile.id) === selectedId)) {
      setSelectedId(stringValue(profiles[0]?.id, 'event'));
    }
  }, [profiles, selectedId]);

  useEffect(() => {
    const nextDraft = eventProfileDraftFromRecord(selected);
    const selectedChanged = profileBaselineId.current !== selectedProfileId;
    if (!selectedChanged && profileBaselineJson.current) {
      if (builderHasFocus()) {
        return;
      }
      try {
        if (serializeProfileDraft(draftRef.current) !== profileBaselineJson.current) {
          return;
        }
      } catch {
        return;
      }
    }
    setDraft(nextDraft);
    profileBaselineId.current = selectedProfileId;
    try {
      profileBaselineJson.current = serializeProfileDraft(nextDraft);
      setProfileSaveError('');
    } catch {
      profileBaselineJson.current = selectedProfileJson;
    }
  }, [builderHasFocus, props.config, selectedProfileId, selectedProfileJson, serializeProfileDraft]);

  useEffect(() => {
    const nextCalendars = eventCalendarDrafts(props.config);
    if (calendarBaselineJson.current && (builderHasFocus() || calendarDraftHasLocalChanges())) {
      return;
    }
    calendarsRef.current = nextCalendars;
    setCalendars(nextCalendars);
    try {
      calendarBaselineJson.current = serializeCalendarDrafts(nextCalendars);
      setCalendarSaveError('');
    } catch {
      calendarBaselineJson.current = JSON.stringify(nextCalendars);
    }
  }, [builderHasFocus, calendarDraftHasLocalChanges, props.config, serializeCalendarDrafts]);

  const locationQuestionOptions = draft.questions
    .filter((question) => question.type === 'text' || question.type === 'choice')
    .map((question) => ({
      value: question.key,
      label: `${question.prompt || question.key} (${question.key || 'new'})`
    }));
  const childGroupOptions = adoptionSelectOptions(profileOptions.data?.childGroupOptions);
  const selectedCalendar = calendars.find((calendar) => calendar.id === draft.calendar.calendarId);
  const calendarOptions = calendars.map((calendar) => ({
    value: calendar.id,
    label: calendar.label && calendar.label !== calendar.id ? `${calendar.label} / ${calendar.id}` : calendar.id
  }));
  const dateQuestionOptions = draft.questions
    .filter((question) => question.type === 'date')
    .map((question) => ({
      value: question.key,
      label: `${question.prompt || question.key} (${question.key || 'new'})`
    }));
  const timeQuestionOptions = draft.questions
    .filter((question) => question.type === 'time')
    .map((question) => ({
      value: question.key,
      label: `${question.prompt || question.key} (${question.key || 'new'})`
    }));
  const updatePoll = (patch: Partial<EventsProfileDraft['poll']>) => setDraft((current) => ({
    ...current,
    poll: { ...current.poll, ...patch }
  }));
  const updateGroup = (patch: Partial<EventsProfileDraft['group']>) => setDraft((current) => ({
    ...current,
    group: { ...current.group, ...patch }
  }));
  const updateStartTimeAgreement = (patch: Partial<EventsProfileDraft['startTimeAgreement']>) => setDraft((current) => ({
    ...current,
    startTimeAgreement: { ...current.startTimeAgreement, ...patch }
  }));
  const updateStartTimeCandidates = (
    band: keyof EventsProfileDraft['startTimeAgreement']['candidateTimes'],
    values: string[]
  ) => setDraft((current) => ({
    ...current,
    startTimeAgreement: {
      ...current.startTimeAgreement,
      candidateTimes: { ...current.startTimeAgreement.candidateTimes, [band]: values }
    }
  }));
  const updateEventGroupHint = (patch: Partial<EventsProfileDraft['eventGroupHint']>) => setDraft((current) => ({
    ...current,
    eventGroupHint: { ...current.eventGroupHint, ...patch }
  }));
  const updateEventEditAnnouncement = (patch: Partial<EventsProfileDraft['eventEditAnnouncement']>) => setDraft((current) => ({
    ...current,
    eventEditAnnouncement: { ...current.eventEditAnnouncement, ...patch }
  }));
  const updateLocation = (patch: Partial<EventsProfileDraft['location']>) => setDraft((current) => ({
    ...current,
    location: { ...current.location, ...patch }
  }));
  const updateCalendar = (patch: Partial<EventsProfileDraft['calendar']>) => setDraft((current) => ({
    ...current,
    calendar: { ...current.calendar, ...patch }
  }));
  const updateWeather = (patch: Partial<EventsProfileDraft['weather']>) => setDraft((current) => ({
    ...current,
    weather: { ...current.weather, ...patch }
  }));
  const updateCalendarResource = (patch: Partial<EventCalendarDraft>) => {
    if (!selectedCalendar) return;
    const nextCalendars = calendarsRef.current.map((calendar) =>
      calendar.id === selectedCalendar.id ? { ...calendar, ...patch } : calendar
    );
    calendarsRef.current = nextCalendars;
    setCalendars(nextCalendars);
  };

  const performCalendarSave = useCallback(async (
    request: EventCalendarSaveRequest
  ): Promise<boolean> => {
    let sequence = 0;
    try {
      const serialized = serializeCalendarDrafts(request.calendars);
      if (serialized === calendarBaselineJson.current) {
        setCalendarSaveError('');
        return true;
      }
      sequence = calendarSaveSequence.current + 1;
      calendarSaveSequence.current = sequence;
      setSavingCalendar(true);
      await props.onSaved(
        { ...props.config, calendars: request.calendars.map(eventCalendarRecordFromDraft), eventProfiles: profiles },
        request.successMessage,
        { reloadControls: false, changedConfigPaths: ['calendars'] }
      );
      if (sequence === calendarSaveSequence.current) {
        calendarBaselineJson.current = serialized;
        setCalendarSaveError('');
      }
      return true;
    } catch (error) {
      if (sequence === 0 || sequence === calendarSaveSequence.current) {
        setCalendarSaveError(errorMessage(error));
      }
      return false;
    } finally {
      if (sequence === 0 || sequence === calendarSaveSequence.current) {
        setSavingCalendar(false);
      }
    }
  }, [profiles, props.config, props.onSaved, serializeCalendarDrafts]);

  const saveCalendarResource = async (
    patch: Partial<EventCalendarDraft>,
    successMessage = 'Calendar settings saved.'
  ): Promise<void> => {
    if (!selectedCalendar) return;
    const nextCalendars = calendarsRef.current.map((calendar) =>
      calendar.id === selectedCalendar.id ? { ...calendar, ...patch } : calendar
    );
    calendarsRef.current = nextCalendars;
    setCalendars(nextCalendars);
    await calendarSaveQueue.current.enqueue({ calendars: nextCalendars, successMessage }, performCalendarSave);
  };
  const performProfileSave = useCallback(async (
    request: EventsProfileSaveRequest
  ): Promise<boolean> => {
    const { draft: nextDraft, successMessage } = request;
    let sequence = 0;
    try {
      const profile = eventProfileRecordFromDraft(nextDraft, new Set(calendars.map((calendar) => calendar.id)));
      const serialized = JSON.stringify(profile);
      if (serialized === profileBaselineJson.current) {
        setProfileSaveError('');
        return true;
      }
      const nextProfiles = upsertProfile(profiles, profileBaselineId.current || stringValue(selected.id), profile);
      sequence = profileSaveSequence.current + 1;
      profileSaveSequence.current = sequence;
      setSavingProfile(true);
      await props.onSaved(
        { ...props.config, calendars: calendars.map(eventCalendarRecordFromDraft), eventProfiles: nextProfiles },
        successMessage,
        { reloadControls: successMessage !== '', changedConfigPaths: ['eventProfiles'] }
      );
      const latestSave = sequence === profileSaveSequence.current;
      const activeDraftMatchesSaved = latestSave && (() => {
        try {
          return serializeProfileDraft(draftRef.current) === serialized;
        } catch {
          return false;
        }
      })();
      if (latestSave) {
        profileBaselineJson.current = serialized;
        setProfileSaveError('');
      }
      if (activeDraftMatchesSaved) {
        setProfiles(nextProfiles);
        setSelectedId(stringValue(profile.id));
        profileBaselineId.current = stringValue(profile.id);
      }
      return true;
    } catch (error) {
      const text = errorMessage(error);
      const latestSave = sequence === 0 || sequence === profileSaveSequence.current;
      if (latestSave) {
        setProfileSaveError(text);
      }
      if (successMessage && latestSave) {
        message.error(text);
      }
      return false;
    } finally {
      if (sequence === 0 || sequence === profileSaveSequence.current) {
        setSavingProfile(false);
      }
    }
  }, [calendars, message, profiles, props.config, props.onSaved, selected.id, serializeProfileDraft]);

  const saveProfileDraft = useCallback(async (
    nextDraft: EventsProfileDraft = draft,
    successMessage = ''
  ): Promise<boolean> => profileSaveQueue.current.enqueue({ draft: nextDraft, successMessage }, performProfileSave), [draft, performProfileSave]);

  const cancelScheduledProfileAutosave = useCallback(() => {
    if (profileAutosaveTimer.current === undefined) {
      return;
    }
    window.clearTimeout(profileAutosaveTimer.current);
    profileAutosaveTimer.current = undefined;
  }, []);

  const saveScopeMemberAccess = useCallback(async (allowScopeMemberCreation: boolean): Promise<void> => {
    const previousValue = draftRef.current.allowScopeMemberCreation;
    const nextDraft = {
      ...draftRef.current,
      allowScopeMemberCreation
    };
    setDraft(nextDraft);
    const saved = await saveProfileDraft(nextDraft);
    if (saved) {
      return;
    }
    setDraft((current) => current.allowScopeMemberCreation === allowScopeMemberCreation
      ? { ...current, allowScopeMemberCreation: previousValue }
      : current);
    throw new Error('Event profile managed-scope access was not saved.');
  }, [saveProfileDraft]);

  const renameEventQuestion = useCallback((oldKey: string, newKeyInput: string) => {
    const newKey = newKeyInput.trim();
    if (newKey === oldKey) {
      return;
    }
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(newKey)) {
      message.error('Question keys must start with a letter and contain only letters, numbers, underscores, and hyphens.');
      return;
    }
    if (draftRef.current.questions.some((question) => question.key === newKey)) {
      message.error(`Question key already exists: ${newKey}`);
      return;
    }
    modal.confirm({
      title: `Rename ${oldKey} to ${newKey}?`,
      content: 'This atomically rewrites every profile reference and template token, and migrates stored answers for this scope and profile. In-flight flows using the old profile revision will be rejected.',
      okText: 'Rename question key',
      onOk: async () => {
        try {
          await profileStructuralMutation.current.run(cancelScheduledProfileAutosave, async () => {
            const saved = await saveProfileDraft(draftRef.current);
            if (!saved) {
              throw new Error('Save the current profile changes before renaming its question key.');
            }
            const expectedProfile = eventProfileRecordFromDraft(
              draftRef.current,
              new Set(calendarsRef.current.map((calendar) => calendar.id))
            );
            const endpoint = withQueryParams(
              builderEndpoint(props.control, 'renameQuestion', { scopeId: props.scopeId }),
              { runtimeBindingId: props.runtimeBindingId }
            );
            const result = await api<JsonRecord>(endpoint, {
              method: 'POST',
              bodyJson: {
                profileId: selectedProfileId,
                oldKey,
                newKey,
                expectedProfile,
                confirm: true
              }
            });
            const nextConfig = asRecord(result.config);
            const nextProfiles = eventProfiles(nextConfig);
            const renamedProfile = asRecord(result.profile);
            const nextDraft = eventProfileDraftFromRecord(renamedProfile);
            setProfiles(nextProfiles);
            setDraft(nextDraft);
            draftRef.current = nextDraft;
            profileBaselineId.current = stringValue(renamedProfile.id, selectedProfileId);
            profileBaselineJson.current = serializeProfileDraft(nextDraft);
            setProfileSaveError('');
            message.success(`Question key renamed. ${numberValue(result.migratedEvents)} stored event(s) migrated.`);
          });
        } catch (error) {
          const text = errorMessage(error);
          setProfileSaveError(text);
          message.error(text);
          throw error;
        }
      }
    });
  }, [cancelScheduledProfileAutosave, message, modal, props.control, props.runtimeBindingId, props.scopeId, saveProfileDraft, selectedProfileId, serializeProfileDraft]);

  useEffect(() => {
    cancelScheduledProfileAutosave();
    if (!profileStructuralMutation.current.allowsRoutineWork()) {
      return;
    }
    const timer = window.setTimeout(() => {
      if (profileAutosaveTimer.current === timer) {
        profileAutosaveTimer.current = undefined;
      }
      if (!profileStructuralMutation.current.allowsRoutineWork()) {
        return;
      }
      void saveProfileDraft(draft);
    }, 700);
    profileAutosaveTimer.current = timer;
    return () => {
      if (profileAutosaveTimer.current === timer) {
        cancelScheduledProfileAutosave();
      }
    };
  }, [cancelScheduledProfileAutosave, draft, saveProfileDraft]);

  const addProfile = async () => {
    const profile = defaultEventProfile(uniqueProfileId(profiles, 'event'));
    const nextProfiles = [...profiles, profile];
    setProfiles(nextProfiles);
    setSelectedId(stringValue(profile.id));
    try {
      await props.onSaved({ ...props.config, calendars: calendars.map(eventCalendarRecordFromDraft), eventProfiles: nextProfiles }, 'Event profile saved.');
      profileBaselineId.current = stringValue(profile.id);
      profileBaselineJson.current = serializeProfileDraft(eventProfileDraftFromRecord(profile));
      setProfileSaveError('');
    } catch (error) {
      const text = errorMessage(error);
      setProfileSaveError(text);
      message.error(text);
    }
  };

  const generateCalendar = async () => {
    const calendar = defaultEventCalendarDraft(uniqueCalendarId(calendars, draft.id || 'calendar'), draft.label || draft.id || 'Calendar');
    const nextCalendars = [...calendars, calendar];
    const nextDraft = {
      ...draft,
      calendar: {
        ...draft.calendar,
        calendarId: calendar.id
      }
    };
    try {
      const profile = eventProfileRecordFromDraft(nextDraft, new Set(nextCalendars.map((candidate) => candidate.id)));
      const nextProfiles = upsertProfile(profiles, stringValue(selected.id), profile);
      await props.onSaved({ ...props.config, calendars: nextCalendars.map(eventCalendarRecordFromDraft), eventProfiles: nextProfiles }, 'Event profile saved.');
      setProfiles(nextProfiles);
      calendarsRef.current = nextCalendars;
      setCalendars(nextCalendars);
      setDraft(nextDraft);
      setSelectedId(stringValue(profile.id));
      calendarBaselineJson.current = serializeCalendarDrafts(nextCalendars);
      setCalendarSaveError('');
      message.success('Calendar generated.');
    } catch (error) {
      message.error(errorMessage(error));
    }
  };

  const deleteProfile = () => {
    if (profiles.length <= 1) {
      message.error('At least one event profile is required.');
      return;
    }
    modal.confirm({
      title: 'Delete event profile',
      content: `Delete ${stringValue(selected.label ?? selected.id)} from ${props.scopeId}?`,
      okButtonProps: { danger: true },
      onOk: async () => {
        const nextProfiles = profiles.filter((profile) => stringValue(profile.id) !== stringValue(selected.id));
        setProfiles(nextProfiles);
        setSelectedId(stringValue(nextProfiles[0]?.id));
        try {
          await props.onSaved({ ...props.config, calendars: calendars.map(eventCalendarRecordFromDraft), eventProfiles: nextProfiles }, 'Event profile saved.');
          setProfileSaveError('');
        } catch (error) {
          const text = errorMessage(error);
          setProfileSaveError(text);
          message.error(text);
        }
      }
    });
  };

  return (
    <EventTemplateLocaleContext.Provider value={stringValue(profileOptions.data?.locale, 'en')}>
    <div
      ref={builderRootRef}
      data-operator-editor
      onFocusCapture={() => setBuilderFocused(true)}
      onBlurCapture={(event) => {
        const nextTarget = event.relatedTarget;
        if (!(nextTarget instanceof Node) || !event.currentTarget.contains(nextTarget)) {
          setBuilderFocused(false);
        }
      }}
    >
      <Card title="Event profiles">
        <Space direction="vertical" size="large" className="full-width">
          <Space wrap>
            <Select
              value={stringValue(selected.id)}
              style={{ minWidth: 280 }}
              options={profiles.map((profile) => ({ value: stringValue(profile.id), label: eventProfileLabel(profile) }))}
              onChange={setSelectedId}
            />
            <Button icon={<Plus size={15} />} onClick={() => void addProfile()}>Add profile</Button>
            <Button danger icon={<Trash2 size={15} />} onClick={deleteProfile}>Delete profile</Button>
          </Space>
          <ConfiguredTextPath path={['eventProfiles', profiles.findIndex(profile => profile.id === selectedProfileId)]}>
          <GuidedBuilder className="events-profile-builder">
            <div className="page-grid two-column">
              <label className="events-field">
                <span>Profile ID</span>
                <Input value={draft.id} disabled title="Stable identifier used by saved events." />
              </label>
              <label className="events-field">
                <span>Label</span>
                <BuilderTokenTemplateInput label="Profile label" textPath={['label']} value={draft.label} variables={[]} templateDialect="token-substitution-v1" onChange={label => setDraft(current => ({ ...current, label }))} />
              </label>
              <div className="events-field events-permission-field">
                <span>Permission suffix</span>
                <Input
                  addonBefore={EVENT_CREATE_PERMISSION_PREFIX}
                  value={draft.permissionSuffix}
                  placeholder={draft.id || 'event'}
                  onChange={(event) => setDraft((current) => ({ ...current, permissionSuffix: event.target.value }))}
                />
              </div>
              <label className="events-field">
                <span>Date question</span>
                <Select
                  value={draft.startsAtDateQuestionKey || undefined}
                  options={dateQuestionOptions}
                  notFoundContent="Add a date question"
                  onChange={(value) => setDraft((current) => ({ ...current, startsAtDateQuestionKey: value ?? '' }))}
                />
              </label>
              <label className="events-field">
                <span>Time question</span>
                <Select
                  value={draft.startsAtTimeQuestionKey || undefined}
                  options={timeQuestionOptions}
                  notFoundContent="Add a time question"
                  onChange={(value) => setDraft((current) => ({ ...current, startsAtTimeQuestionKey: value ?? '' }))}
                />
              </label>
              <label className="events-field">
                <span>Announcement group override</span>
                <Select
                  allowClear
                  showSearch
                  value={draft.announcementGroupWid || undefined}
                  options={childGroupOptions.map(({ value, label }) => ({ value, label }))}
                  optionFilterProp="label"
                  placeholder="Default announcement group"
                  onChange={(value) => setDraft((current) => ({ ...current, announcementGroupWid: value ?? '' }))}
                />
              </label>
            </div>

            <BuilderSection title="Event creation access">
              <EventsProfilePermissionAssignment
                profileKey={stringValue(selected.id)}
                profilePermissionAction={eventProfilePermissionAction(selected)}
                draftPermissionAction={eventProfilePermissionActionFromDraft(draft)}
                label={draft.label || draft.id || 'Event'}
                scopeMemberAccess={draft.allowScopeMemberCreation}
                scopeId={props.scopeId}
                runtimeBindingId={props.runtimeBindingId}
                refreshKey={props.refreshKey}
                onAuthLost={props.onAuthLost}
                scopeMemberAccessSaving={savingProfile}
                onScopeMemberAccessChange={saveScopeMemberAccess}
                onBeforeApply={() => saveProfileDraft(draft)}
              />
            </BuilderSection>
            <ConfiguredTextSlot slotId="creation" />

            {profileOptions.error ? <Alert type="warning" showIcon message="Unable to load profile options" description={profileOptions.error} /> : null}
            {asArray(profileOptions.data?.warnings).map((warning, index) => (
              <Alert key={index} type="warning" showIcon message={stringValue(warning)} />
            ))}

            <EventsQuestionBuilder
              questions={draft.questions}
              onChange={(questions) => setDraft((current) => reconcileEventQuestionReferences(current, questions))}
              onRenameKey={renameEventQuestion}
            />
            <BuilderTokenTemplateInput label="Optional question suffix" textPath={['optionalPromptSuffix']} value={draft.optionalPromptSuffix}
              variables={eventOptionalPromptTemplateVariables(draft.questions)} conditionVariables={eventOptionalPromptTemplateVariables(draft.questions)}
              mentionSupport={!draft.questions.some(question => question.type === 'choice' && !question.required)} templateActivation="when-used" onChange={optionalPromptSuffix => setDraft(current => ({ ...current, optionalPromptSuffix }))} />

            <BuilderSection
              title="Start-time agreement"
              description="When the organizer omits the optional start time, Poll Assistant privately sends ballots to event-group participants, coalesces the result, and updates the group and calendar. Existing and adopted events are not enrolled retroactively."
            >
              <Space direction="vertical" size="middle" className="full-width">
                <Checkbox
                  checked={draft.startTimeAgreement.enabled}
                  onChange={(event) => {
                    const enabled = event.target.checked;
                    setDraft((current) => ({
                      ...current,
                      startTimeAgreement: { ...current.startTimeAgreement, enabled },
                      questions: enabled
                        ? current.questions.map((question) => question.key === current.startsAtTimeQuestionKey
                          ? { ...question, required: false }
                          : question)
                        : current.questions
                    }));
                  }}
                >
                  Start a private agreement when no time is supplied
                </Checkbox>
                <Alert
                  type="info"
                  showIcon
                  message="Private delivery is required"
                  description="Ballots are always delivered in PM. Named disclosure may still be used; hidden disclosure is also valid. Group delivery cannot hide voters. Ties with at least one response are resolved by an audited bot random draw."
                />
                <div className="page-grid two-column">
                  <label className="events-field">
                    <span>Voter disclosure</span>
                    <Select
                      value={draft.startTimeAgreement.voterDisclosure}
                      options={[
                        { value: 'named', label: 'Named voters' },
                        { value: 'hidden', label: 'Hidden voters' }
                      ]}
                      onChange={(voterDisclosure) => updateStartTimeAgreement({ voterDisclosure })}
                    />
                  </label>
                  <label className="events-field">
                    <span>Part-of-day round (minutes)</span>
                    <InputNumber
                      min={1}
                      max={1440}
                      value={draft.startTimeAgreement.bandVotingWindowMinutes}
                      className="full-width"
                      onChange={(value) => {
                        if (value !== null) {
                          updateStartTimeAgreement({ bandVotingWindowMinutes: value });
                        }
                      }}
                    />
                  </label>
                  <label className="events-field">
                    <span>Exact-time round (minutes)</span>
                    <InputNumber
                      min={1}
                      max={1440}
                      value={draft.startTimeAgreement.exactTimeVotingWindowMinutes}
                      className="full-width"
                      onChange={(value) => {
                        if (value !== null) {
                          updateStartTimeAgreement({ exactTimeVotingWindowMinutes: value });
                        }
                      }}
                    />
                  </label>
                </div>
                <div className="page-grid single-column">
                  {(['morning', 'afternoon', 'evening'] as const).map((band) => (
                    <label className="events-field" key={band}>
                      <span>{band[0]!.toUpperCase() + band.slice(1)} candidates</span>
                      <StringListInput
                        mode="tags"
                        maxCount={12}
                        value={draft.startTimeAgreement.candidateTimes[band]}
                        placeholder="Add HH:mm times"
                        tokenSeparators={[',', '\n']}
                        onChange={(values) => updateStartTimeCandidates(band, values)}
                      />
                    </label>
                  ))}
                </div>
              </Space>
            </BuilderSection>
            <ConfiguredTextSlot slotId="start-time" />

            <BuilderSection
              title="Event location"
              description="Defines the canonical place used for the calendar and all event weather requests. Question answers are geocoded and confirmed by the event creator."
            >
              <div className="page-grid two-column">
                <label className="events-field">
                  <span>Location source</span>
                  <Select
                    value={draft.location.source}
                    options={[
                      { value: 'question', label: 'Event question' },
                      { value: 'fixed', label: 'Fixed place' }
                    ]}
                    onChange={(source) => updateLocation({ source })}
                  />
                </label>
                {draft.location.source === 'question' ? (
                  <label className="events-field">
                    <span>Location question</span>
                    <Select
                      value={draft.location.questionKey || undefined}
                      options={locationQuestionOptions}
                      notFoundContent="Add a text or choice question"
                      onChange={(questionKey) => updateLocation({ questionKey: questionKey ?? '' })}
                    />
                  </label>
                ) : (
                  <>
                    <label className="events-field">
                      <span>Place label</span>
                      <BuilderTokenTemplateInput label="Place label" textPath={['location', 'label']} value={draft.location.label} variables={[]} templateDialect="token-substitution-v1"
                        onChange={label => updateLocation({ label })} />
                    </label>
                    <label className="events-field">
                      <span>Latitude</span>
                      <InputNumber
                        min={-90}
                        max={90}
                        value={draft.location.latitude}
                        className="full-width"
                        onChange={(latitude) => updateLocation({
                          latitude: typeof latitude === 'number' ? latitude : null
                        })}
                      />
                    </label>
                    <label className="events-field">
                      <span>Longitude</span>
                      <InputNumber
                        min={-180}
                        max={180}
                        value={draft.location.longitude}
                        className="full-width"
                        onChange={(longitude) => updateLocation({
                          longitude: typeof longitude === 'number' ? longitude : null
                        })}
                      />
                    </label>
                    <label className="events-field">
                      <span>Timezone</span>
                      <Input
                        value={draft.location.timezone}
                        placeholder="Europe/Lisbon"
                        onChange={(event) => updateLocation({ timezone: event.target.value })}
                      />
                    </label>
                  </>
                )}
              </div>
            </BuilderSection>
            <ConfiguredTextSlot slotId="location" />

            <div className="page-grid single-column">
              <EventsTemplateBuilder
                profile={draft}
                label="Poll title template"
                textPath={['poll', 'titleTemplate']} value={draft.poll.titleTemplate}
                onChange={(titleTemplate) => updatePoll({ titleTemplate })}
              />
              <EventsTemplateBuilder
                profile={draft}
                label="Group title template"
                textPath={['group', 'titleTemplate']} value={draft.group.titleTemplate}
                onChange={(titleTemplate) => updateGroup({ titleTemplate })}
              />
            </div>

            <BuilderSection
              title="Poll behaviour"
              description="Controls when the poll closes before the event starts, when event subgroups are cleaned up after the event ends, and whether voters may select more than one option."
            >
              <div className="page-grid two-column">
                <label className="events-field">
                  <span>Poll close offset hours</span>
                  <InputNumber min={0} max={720} value={draft.poll.closeOffsetHoursBeforeStart} className="full-width" onChange={(value) => updatePoll({ closeOffsetHoursBeforeStart: Number(value ?? 8) })} />
                </label>
                <label className="events-field">
                  <span>Cleanup offset hours after end</span>
                  <InputNumber min={0} max={8760} value={draft.group.cleanupOffsetHoursAfterEnd} className="full-width" onChange={(value) => updateGroup({ cleanupOffsetHoursAfterEnd: Number(value ?? 48) })} />
                </label>
                <Checkbox checked={draft.poll.allowMultipleAnswers} onChange={(event) => updatePoll({ allowMultipleAnswers: event.target.checked })}>Allow multiple poll answers</Checkbox>
              </div>
            </BuilderSection>
            <ConfiguredTextSlot slotId="poll" />


            <EventsResponseClassBuilder
              responseClasses={draft.poll.responseClasses}
              onChange={(responseClasses) => updatePoll({ responseClasses })}
            />
            <EventsOptionBuilder
              profile={draft}
              options={draft.poll.options}
              responseClasses={draft.poll.responseClasses}
              onChange={(options) => updatePoll({ options })}
              onCountingChange={(options, responseClasses) => updatePoll({ options, responseClasses })}
            />

            <BuilderSection
              title="Event group hint"
              description="Optional join message sent to the announcement group when an event group is created or adopted."
            >
              <Space direction="vertical" size="middle" className="full-width">
                <EventsTemplateBuilder
                  profile={draft}
                  label="Hint template"
                  mentionSupport
                  textPath={['eventGroupHint', 'template']} value={draft.eventGroupHint.template}
                  multiline
                  extraVariables={[...EVENTS_GROUP_HINT_TEMPLATE_TOKENS, ...linkVariables]}
                  onChange={(template) => updateEventGroupHint({ template })}
                />
                <Space wrap>
                  <Tooltip title="Send when the platform creates an event group immediately instead of publishing a poll">
                    <Checkbox
                      checked={draft.eventGroupHint.sendForUnplannedEvents}
                      onChange={(event) => updateEventGroupHint({ sendForUnplannedEvents: event.target.checked })}
                    >
                      Unplanned events
                    </Checkbox>
                  </Tooltip>
                  <Tooltip title="Send when a poll closes and creates an event group">
                    <Checkbox
                      checked={draft.eventGroupHint.sendForPlannedEvents}
                      onChange={(event) => updateEventGroupHint({ sendForPlannedEvents: event.target.checked })}
                    >
                      Planned events
                    </Checkbox>
                  </Tooltip>
                  <Tooltip title="Send when an existing event group is adopted">
                    <Checkbox
                      checked={draft.eventGroupHint.sendForAdoptedEvents}
                      onChange={(event) => updateEventGroupHint({ sendForAdoptedEvents: event.target.checked })}
                    >
                      Adopted events
                    </Checkbox>
                  </Tooltip>
                </Space>
              </Space>
            </BuilderSection>
            <ConfiguredTextSlot slotId="group" />

            <BuilderSection
              title="Event edit announcement"
              description="Optionally announces confirmed event changes in the event's persisted announcement group. Each edit is delivered at most once."
            >
              <Space direction="vertical" size="middle" className="full-width">
                <Checkbox
                  checked={draft.eventEditAnnouncement.enabled}
                  onChange={(event) => updateEventEditAnnouncement({ enabled: event.target.checked })}
                >
                  Announce event edits
                </Checkbox>
                <EventsTemplateBuilder
                  profile={draft}
                  label="Edit announcement template"
                  mentionSupport
                  textPath={['eventEditAnnouncement', 'template']} value={draft.eventEditAnnouncement.template}
                  multiline
                  extraVariables={[...EVENTS_EDIT_ANNOUNCEMENT_TEMPLATE_TOKENS, ...linkVariables]}
                  onChange={(template) => updateEventEditAnnouncement({ template })}
                />
              </Space>
            </BuilderSection>

            <BuilderSection
              title="Calendar"
              description="Configures the scoped calendar subscription feed for events from this profile. The calendar uses the canonical event location configured above."
            >
              <Typography.Text type="secondary">Publish a scoped subscription feed for event subscribers.</Typography.Text>
              <div className="page-grid two-column">
                <label className="events-field">
                  <span>Calendar export</span>
                  <Select
                    allowClear
                    value={draft.calendar.calendarId || undefined}
                    options={calendarOptions}
                    placeholder="Select calendar"
                    notFoundContent="Generate a calendar"
                    onChange={(value) => updateCalendar({ calendarId: value ?? '' })}
                  />
                </label>
                <Typography.Text type="secondary">Manage exports in Calendars. Profile calendar wording is edited below.</Typography.Text>
                <label className="events-field">
                  <span>Calendar ID</span>
                  <Input disabled value={selectedCalendar?.id ?? 'No calendar selected'} />
                </label>
                <label className="events-field">
                  <span>Day-trip duration minutes</span>
                  <InputNumber min={1} max={1439} value={draft.calendar.durationMinutes} className="full-width" onChange={(value) => updateCalendar({ durationMinutes: Number(value ?? 240) })} />
                </label>
              </div>
              <EventsTemplateBuilder
                profile={draft}
                label="Calendar title template"
                textPath={['calendar', 'titleTemplate']} value={draft.calendar.titleTemplate}
                onChange={(titleTemplate) => updateCalendar({ titleTemplate })}
              />
              <EventsTemplateBuilder
                profile={draft}
                label="Calendar description template"
                textPath={['calendar', 'descriptionTemplate']} value={draft.calendar.descriptionTemplate}
                multiline
                onChange={(descriptionTemplate) => updateCalendar({ descriptionTemplate })}
              />
              <EventsCalendarHintBuilder
                linkVariables={linkVariables}
                profile={draft}
                calendar={selectedCalendar}
                value={draft.calendar.hint}
                onChange={(hint) => updateCalendar({ hint })}
              />
            </BuilderSection>

            <BuilderSection
              title="Weather"
              description="Sends forecasts for the remaining event days into the event subgroup when official.weather is installed and enabled for the scope."
            >
              <Space direction="vertical" size="middle" className="full-width">
                <Space wrap>
                  <Checkbox
                    checked={draft.weather.enabled}
                    onChange={(event) => updateWeather({ enabled: event.target.checked })}
                  >
                    Send event forecasts
                  </Checkbox>
                  <label className="events-field">
                    <span>Forecast send time</span>
                    <Input
                      type="time"
                      disabled={!draft.weather.enabled}
                      value={draft.weather.sendAtLocalTime}
                      onChange={(event) => updateWeather({ sendAtLocalTime: event.target.value })}
                    />
                  </label>
                </Space>
                <Typography.Paragraph type="secondary">
                  Updates are sent 15, 12, 7, 2 and 1 days before the event, on the event day, and daily during multi-day events.
                  Open-Meteo&apos;s 16-day window includes today. Groups created inside that window receive an immediate forecast,
                  followed by the remaining scheduled updates. Each update includes the remaining event days available within the forecast window.
                </Typography.Paragraph>
                <Alert
                  type="info"
                  showIcon
                  message="Weather metrics come from official.weather"
                  description="Temperature, humidity, precipitation, wind, tide, waves, ocean current, and sea temperature follow the weather plugin controls for this scope. Marine information is sent in a separate chat bubble."
                />
                <EventsTemplateBuilder
                  profile={draft}
                  label="Weather forecast template"
                  mentionSupport
                  textPath={['weather', 'template']} value={draft.weather.template}
                  multiline
                  extraVariables={EVENTS_WEATHER_TEMPLATE_TOKENS}
                  onChange={(template) => updateWeather({ template })}
                />
              </Space>
            </BuilderSection>
            <ConfiguredTextSlot slotId="weather" />

            {profileSaveError ? (
              <Alert type="warning" showIcon message="Profile changes have not been saved" description={profileSaveError} />
            ) : savingProfile ? (
              <Typography.Text type="secondary">Saving profile changes...</Typography.Text>
            ) : null}
          </GuidedBuilder>
          </ConfiguredTextPath>
        </Space>
      </Card>
    </div>
    </EventTemplateLocaleContext.Provider>
  );
}

function EventsProfilePermissionAssignment(props: {
  profileKey: string;
  profilePermissionAction: string;
  draftPermissionAction: string;
  label: string;
  scopeMemberAccess: boolean;
  scopeId: string;
  runtimeBindingId: string;
  refreshKey: number;
  onAuthLost: () => void;
  scopeMemberAccessSaving: boolean;
  onScopeMemberAccessChange: (enabled: boolean) => Promise<void>;
  onBeforeApply: () => Promise<boolean>;
}): ReactElement {

  const [localRefresh, setLocalRefresh] = useState(0);
  const [pendingPreviousAction, setPendingPreviousAction] = useState<string | undefined>();
  const previousProfileKey = useRef(props.profileKey);
  const previousPersistedAction = useRef(props.profilePermissionAction);
  const permission = {
    profileAction: props.profilePermissionAction,
    draftAction: props.draftPermissionAction,
    label: props.label || 'Event'
  };
  const persistedActionChangedThisRender = previousProfileKey.current === props.profileKey &&
    previousPersistedAction.current !== permission.profileAction
    ? previousPersistedAction.current
    : undefined;
  const sourceProfileAction = pendingPreviousAction ?? persistedActionChangedThisRender ?? permission.profileAction;
  const previousAction = sourceProfileAction !== permission.draftAction ? sourceProfileAction : undefined;
  const permissions = useOptionalPageData<JsonRecord>(
    props.runtimeBindingId && props.scopeId
      ? withQueryParams('/api/v1/permissions', { runtimeBindingId: props.runtimeBindingId, filter: props.scopeId, scopeId: props.scopeId })
      : null,
    props.refreshKey + localRefresh,
    props.onAuthLost
  );

  useEffect(() => {
    if (previousProfileKey.current !== props.profileKey) {
      previousProfileKey.current = props.profileKey;
      previousPersistedAction.current = props.profilePermissionAction;
      setPendingPreviousAction(undefined);
      return;
    }
    if (previousPersistedAction.current !== props.profilePermissionAction) {
      const priorAction = previousPersistedAction.current;
      previousPersistedAction.current = props.profilePermissionAction;
      setPendingPreviousAction((current) => current ?? priorAction);
    }
  }, [props.profileKey, props.profilePermissionAction]);

  const inventory = asRecord(permissions.data?.scopeAccess);
  const inventoryLoading = permissions.loading;
  const inventoryError = permissions.error;
  const overrideRows = asArray(permissions.data?.overrides).map(asRecord)
    .filter((override) =>
      stringValue(override.scopeId) === props.scopeId &&
      [sourceProfileAction, permission.draftAction].includes(stringValue(override.permissionAction))
    );
  const accounts = eventPermissionAccounts(inventory, overrideRows, props.scopeId);

  return (
    <Space direction="vertical" size={8} className="event-permission-inline full-width">
      <Typography.Text type="secondary">{permission.draftAction}</Typography.Text>
      {inventoryError ? <Alert type="error" showIcon message="Unable to load accounts" description={inventoryError} /> : null}
      <AsyncBoundary state={permissions}>
        {() => (
          <>
            <DesiredPermissionSelector
              action={permission.draftAction}
              pluginId="official.community-events"
              scopeMemberAccess={props.scopeMemberAccess}
              scopeAccess={inventory}
              previousAction={previousAction}
              accounts={accounts}
              overrides={overrideRows}
              scopeId={props.scopeId}
              runtimeBindingId={props.runtimeBindingId}
              inventoryLoading={inventoryLoading}
              subjectLabel={`${permission.label} permissions`}
              reason={`Event profile permission ${permission.label}`}
              successMessage="Event permissions saved."
              onBeforeApply={props.onBeforeApply}
              onApplied={() => {
                previousPersistedAction.current = permission.draftAction;
                setPendingPreviousAction(undefined);
                permissions.reload();
                setLocalRefresh((value) => value + 1);
              }}
            />
            <EffectiveScopeMembershipToggle
              checked={props.scopeMemberAccess}
              saving={props.scopeMemberAccessSaving}
              label="Allow active managed-scope members to create this event type"
              successMessage="Event creation managed-scope access saved."
              onChange={props.onScopeMemberAccessChange}
            />
          </>
        )}
      </AsyncBoundary>
    </Space>
  );
}

function EventsQuestionBuilder(props: {
  questions: EventsQuestionDraft[];
  onChange: (questions: EventsQuestionDraft[]) => void;
  onRenameKey: (oldKey: string, newKey: string) => void;
}): ReactElement {
  const [keyDrafts, setKeyDrafts] = useState<Record<string, string>>({});
  const sensors = useSensors(
    useSensor(PointerSensor, { activationConstraint: { distance: 6 } }),
    useSensor(KeyboardSensor, { coordinateGetter: sortableKeyboardCoordinates })
  );
  const questionIds = props.questions.map((question) => question.draftId);
  const update = (index: number, patch: Partial<EventsQuestionDraft>) => {
    props.onChange(props.questions.map((question, questionIndex) => questionIndex === index ? { ...question, ...patch } : question));
  };
  const handleDragEnd = (event: DragEndEvent) => {
    const { active, over } = event;
    if (!over || active.id === over.id) {
      return;
    }
    const oldIndex = questionIds.indexOf(String(active.id));
    const newIndex = questionIds.indexOf(String(over.id));
    if (oldIndex === -1 || newIndex === -1) {
      return;
    }
    props.onChange(arrayMove(props.questions, oldIndex, newIndex));
  };
  const updateType = (index: number, type: EventQuestionType) => {
    const question = props.questions[index];
    const nextType = eventQuestionType(type);
    const choices = question?.choices ?? [];
    update(index, {
      type: nextType,
      choices: nextType === 'choice' && choices.length === 0 ? defaultQuestionChoices() : choices
    });
  };
  const commitKeyRename = (question: EventsQuestionDraft) => {
    const nextKey = keyDrafts[question.draftId];
    setKeyDrafts((current) => {
      const next = { ...current };
      delete next[question.draftId];
      return next;
    });
    if (nextKey !== undefined && nextKey.trim() !== question.key) {
      props.onRenameKey(question.key, nextKey);
    }
  };
  return (
    <BuilderSection
      title="Questions"
      description="Questions asked during event creation. Their keys become template variables and identify the date, time, location, and other event answers."
      extra={
        <Button
          icon={<Plus size={15} />}
          onClick={() => props.onChange([...props.questions, {
            draftId: uniqueDraftId(props.questions, 'question-card', 'draftId'),
            key: uniqueDraftId(props.questions, 'question', 'key'),
            prompt: 'Question',
            type: 'text',
            required: true,
            choices: []
          }])}
        >
          Add question
        </Button>
      }
    >
      <ConfiguredTextSlot slotId="questions" />
      <DndContext
        sensors={sensors}
        collisionDetection={closestCenter}
        modifiers={[restrictToVerticalAxis]}
        onDragEnd={handleDragEnd}
      >
        <SortableContext items={questionIds} strategy={verticalListSortingStrategy}>
          <BuilderItemList>
            {props.questions.map((question, index) => {
              const priorVariables = eventQuestionTemplateVariables(props.questions.slice(0, index));
              return (
                <SortableQuestionCard key={question.draftId} question={question}>
                <div className="guided-builder-grid events-row-grid">
                  <label className="events-field">
                    <span>Key</span>
                    <Input
                      value={keyDrafts[question.draftId] ?? question.key}
                      onChange={(event) => setKeyDrafts((current) => ({
                        ...current,
                        [question.draftId]: event.target.value
                      }))}
                      onBlur={() => commitKeyRename(question)}
                      onPressEnter={(event) => event.currentTarget.blur()}
                    />
                  </label>
                  <BuilderTokenTemplateInput
                    label="Prompt"
                    mentionSupport={question.type !== 'choice'}
                    textPath={['questions', index, 'prompt']} value={question.prompt}
                    variables={priorVariables}
                    conditionVariables={priorVariables}
                    templateActivation="when-used"
                    emptyResult="reject"
                    multiline
                    onChange={(prompt) => update(index, { prompt })}
                  />
                  <label className="events-field">
                    <span>Answer type</span>
                    <Select
                      value={question.type}
                      options={[
                        { value: 'text', label: 'Open ended' },
                        { value: 'choice', label: 'Answer choices' },
                        { value: 'date', label: 'Date' },
                        { value: 'time', label: 'Time' }
                      ]}
                      onChange={(value) => updateType(index, value)}
                    />
                  </label>
                  <Checkbox checked={question.required} onChange={(event) => update(index, { required: event.target.checked })}>Required</Checkbox>
                  <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.questions.filter((_, questionIndex) => questionIndex !== index))}>Remove</Button>
                </div>
                {question.type === 'choice' ? (
                  <EventsQuestionChoiceBuilder
                    questionIndex={index}
                    choices={question.choices}
                    templateVariables={priorVariables}
                    onChange={(choices) => update(index, { choices })}
                  />
                ) : null}
                </SortableQuestionCard>
              );
            })}
          </BuilderItemList>
        </SortableContext>
      </DndContext>
    </BuilderSection>
  );
}

function SortableQuestionCard(props: { question: EventsQuestionDraft; children: ReactNode }): ReactElement {
  const {
    attributes,
    isDragging,
    listeners,
    setNodeRef,
    transform,
    transition
  } = useSortable({ id: props.question.draftId });
  const style: CSSProperties = {
    transform: CSS.Transform.toString(transform),
    transition
  };
  const label = props.question.prompt || props.question.key || 'question';
  return (
    <div
      ref={setNodeRef}
      className={['events-sortable-question', isDragging ? 'events-sortable-question-dragging' : undefined].filter(Boolean).join(' ')}
      style={style}
    >
      <BuilderItemCard>
        <div className="events-question-card">
          <Tooltip title="Drag to reorder">
            <Button
              type="text"
              className="events-question-drag-handle"
              icon={<GripVertical size={15} />}
              aria-label={`Drag ${label}`}
              {...attributes}
              {...listeners}
            />
          </Tooltip>
          <div className="events-question-card-body">
            {props.children}
          </div>
        </div>
      </BuilderItemCard>
    </div>
  );
}

function EventsQuestionChoiceBuilder(props: {
  questionIndex: number;
  choices: EventsQuestionChoiceDraft[];
  templateVariables: BuilderTemplateVariable[];
  onChange: (choices: EventsQuestionChoiceDraft[]) => void;
}): ReactElement {
  const update = (index: number, patch: Partial<EventsQuestionChoiceDraft>) => {
    props.onChange(props.choices.map((choice, choiceIndex) => choiceIndex === index ? { ...choice, ...patch } : choice));
  };
  return (
    <div className="events-choice-list">
      {props.choices.map((choice, index) => (
        <div className="events-choice-grid" key={index}>
          <label className="events-field">
            <span>Choice ID</span>
            <Input value={choice.id} disabled title="Stable identifier used by saved events." />
          </label>
          <BuilderTokenTemplateInput
            label="Choice label"
            textPath={['questions', props.questionIndex, 'choices', index, 'label']} value={choice.label}
            variables={props.templateVariables}
            conditionVariables={props.templateVariables}
            templateActivation="when-used"
            emptyResult="reject"
            onChange={(label) => update(index, { label })}
          />
          <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.choices.filter((_, choiceIndex) => choiceIndex !== index))}>Remove</Button>
        </div>
      ))}
      <Button
        icon={<Plus size={15} />}
        onClick={() => props.onChange([...props.choices, {
          id: uniqueDraftId(props.choices, 'choice', 'id'),
          label: 'Choice'
        }])}
      >
        Add choice
      </Button>
    </div>
  );
}

function EventsResponseClassBuilder(props: {
  responseClasses: EventsResponseClassDraft[];
  onChange: (responseClasses: EventsResponseClassDraft[]) => void;
}): ReactElement {
  const update = (index: number, patch: Partial<EventsResponseClassDraft>) => {
    props.onChange(props.responseClasses.map((responseClass, responseClassIndex) => responseClassIndex === index ? { ...responseClass, ...patch } : responseClass));
  };
  return (
    <BuilderSection
      title="Response classes"
      description="Reusable meaning buckets for poll options. Event group classes add voters to the event subgroup; attendance count classes count voters as attendees."
      extra={
        <Button
          icon={<Plus size={15} />}
          onClick={() => props.onChange([...props.responseClasses, {
            draftId: uniqueDraftId(props.responseClasses, 'response-card', 'draftId'),
            id: uniqueDraftId(props.responseClasses, 'response', 'id'),
            label: 'Response',
            includeInEventGroup: false,
            includeInAttendanceCount: false
          }])}
        >
          Add class
        </Button>
      }
    >
      <BuilderItemList>
        {props.responseClasses.map((responseClass, index) => (
          <BuilderItemCard key={responseClass.draftId}>
            <div className="guided-builder-grid events-row-grid">
              <label className="events-field">
                <span>ID</span>
                <Input value={responseClass.id} disabled title="Stable identifier used by saved events." />
              </label>
              <label className="events-field">
                <span>Label</span>
                <BuilderTokenTemplateInput label="Response class label" textPath={['poll', 'responseClasses', index, 'label']} value={responseClass.label} variables={[]} templateDialect="token-substitution-v1" onChange={label => update(index, { label })} />
              </label>
              <Checkbox checked={responseClass.includeInEventGroup} onChange={(event) => update(index, { includeInEventGroup: event.target.checked })}>Event group</Checkbox>
              <Checkbox checked={responseClass.includeInAttendanceCount} onChange={(event) => update(index, { includeInAttendanceCount: event.target.checked })}>Attendance count</Checkbox>
              <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.responseClasses.filter((_, responseClassIndex) => responseClassIndex !== index))}>Remove</Button>
            </div>
          </BuilderItemCard>
        ))}
      </BuilderItemList>
    </BuilderSection>
  );
}

function EventsOptionBuilder(props: {
  profile: EventsProfileDraft;
  options: EventsOptionDraft[];
  responseClasses: EventsResponseClassDraft[];
  onChange: (options: EventsOptionDraft[]) => void;
  onCountingChange: (options: EventsOptionDraft[], responseClasses: EventsResponseClassDraft[]) => void;
}): ReactElement {
  const locale = useContext(EventTemplateLocaleContext);
  const responseClassOptions = props.responseClasses.map((responseClass) => ({ value: responseClass.id, label: responseClass.label || responseClass.id }));
  const defaultResponseClassId = props.responseClasses[0]?.id ?? '';
  const update = (index: number, patch: Partial<EventsOptionDraft>) => {
    props.onChange(props.options.map((option, optionIndex) => optionIndex === index ? { ...option, ...patch } : option));
  };
  return (
    <>
      <BuilderSection
        title="Poll options"
        description="The exact WhatsApp poll choices. IDs are stable internal names used by vote counting and automation; labels are what voters see in WhatsApp."
        extra={
          <Button
            icon={<Plus size={15} />}
            onClick={() => props.onChange([...props.options, {
              draftId: uniqueDraftId(props.options, 'option-card', 'draftId'),
              id: uniqueDraftId(props.options, 'option', 'id'),
              label: 'Option',
              responseClassId: defaultResponseClassId
            }])}
          >
            Add option
          </Button>
        }
      >
        <BuilderItemList>
          {props.options.map((option, index) => (
            <BuilderItemCard key={option.draftId}>
              <div className="guided-builder-grid events-row-grid">
                <label className="events-field">
                  <span>ID</span>
                  <Input value={option.id} disabled title="Stable identifier used by saved events." />
                </label>
                <BuilderTokenTemplateInput
                  label="Label"
                  textPath={['poll', 'options', index, 'label']} value={option.label}
                  variables={eventsTemplateVariables(props.profile, locale)}
                  conditionVariables={[...EVENT_SPAN_CONDITION_VARIABLES, ...eventsTemplateVariables(props.profile, locale)]}
                  previewForConditions={(conditions, values) => eventTemplatePreviewScenario(props.profile, eventPreviewPresence(conditions, values), locale)}
                  templateActivation="when-used"
                  emptyResult="reject"
                  onChange={(label) => update(index, { label })}
                />
                <label className="events-field">
                  <span>Response class</span>
                  <Select value={option.responseClassId || undefined} options={responseClassOptions} onChange={(value) => update(index, { responseClassId: value ?? '' })} />
                </label>
                <Button danger type="text" icon={<Trash2 size={15} />} onClick={() => props.onChange(props.options.filter((_, optionIndex) => optionIndex !== index))}>Remove</Button>
              </div>
            </BuilderItemCard>
          ))}
        </BuilderItemList>
      </BuilderSection>
      <EventsPollCountingBuilder
        options={props.options}
        responseClasses={props.responseClasses}
        onChange={props.onCountingChange}
      />
    </>
  );
}

function EventsPollCountingBuilder(props: {
  options: EventsOptionDraft[];
  responseClasses: EventsResponseClassDraft[];
  onChange: (options: EventsOptionDraft[], responseClasses: EventsResponseClassDraft[]) => void;
}): ReactElement {
  const optionSelectOptions = eventPollOptionSelectOptions(props.options);
  const goingIds = eventPollCountingSelection(props.options, props.responseClasses, 'going');
  const notGoingIds = eventPollCountingSelection(props.options, props.responseClasses, 'not-going');
  const applyCounting = (nextGoingIds: string[], nextNotGoingIds: string[]) => {
    const { responseClasses, goingClassId, notGoingClassId } = ensureEventCountingResponseClasses(props.responseClasses);
    const going = new Set(nextGoingIds);
    const notGoing = new Set(nextNotGoingIds.filter((id) => !going.has(id)));
    props.onChange(props.options.map((option) => {
      const optionId = option.id.trim();
      if (going.has(optionId)) {
        return { ...option, responseClassId: goingClassId };
      }
      if (notGoing.has(optionId)) {
        return { ...option, responseClassId: notGoingClassId };
      }
      return option;
    }), responseClasses);
  };
  return (
    <BuilderSection
      title="Poll vote counting"
      description="Shortcut for assigning the typed poll option IDs above to going or not-going behavior without manually editing response classes."
    >
      <div className="page-grid two-column">
        <label className="events-field">
          <span>Counts as going</span>
          <StringListInput
            mode="multiple"
            allowClear
            value={goingIds}
            options={optionSelectOptions.map((option) => ({ ...option, disabled: notGoingIds.includes(option.value) }))}
            placeholder="Select option IDs"
            onChange={(values) => applyCounting(values, notGoingIds)}
          />
        </label>
        <label className="events-field">
          <span>Counts as not going</span>
          <StringListInput
            mode="multiple"
            allowClear
            value={notGoingIds}
            options={optionSelectOptions.map((option) => ({ ...option, disabled: goingIds.includes(option.value) }))}
            placeholder="Select option IDs"
            onChange={(values) => applyCounting(goingIds, values)}
          />
        </label>
      </div>
    </BuilderSection>
  );
}

function EventsTemplateBuilder(props: {
  textPath?: TextPath | undefined;
  mentionSupport?: boolean | undefined;
  profile: EventsProfileDraft;
  label: string;
  value: string;
  multiline?: boolean;
  extraVariables?: BuilderTemplateVariable[] | undefined;
  onChange: (value: string) => void;
}): ReactElement {
  const locale = useContext(EventTemplateLocaleContext);
  const variables = typedEventFields([...eventsTemplateVariables(props.profile, locale), ...(props.extraVariables ?? [])]);
  return (
    <BuilderTokenTemplateInput
      label={props.label}
      textPath={props.textPath}
      mentionSupport={props.mentionSupport}
      value={props.value}
      variables={variables}
      conditionVariables={[...EVENT_SPAN_CONDITION_VARIABLES, ...variables]}
      preview={renderEventsTemplatePreview(props.value, props.profile, locale)}
      previewForConditions={(conditions, values) => eventTemplatePreviewScenario(props.profile, eventPreviewPresence(conditions, values), locale)}
      multiline={props.multiline}
      onChange={props.onChange}
    />
  );
}

function EventsCalendarHintBuilder(props: {
  linkVariables: BuilderTemplateVariable[];
  profile: EventsProfileDraft;
  calendar: EventCalendarDraft | undefined;
  value: EventsProfileDraft['calendar']['hint'];
  onChange: (value: EventsProfileDraft['calendar']['hint']) => void;
}): ReactElement {
  const locale = useContext(EventTemplateLocaleContext);
  const variables = [...eventsTemplateVariables(props.profile, locale), ...EVENTS_CALENDAR_HINT_TEMPLATE_TOKENS, ...props.linkVariables];
  const update = (patch: Partial<EventsProfileDraft['calendar']['hint']>) => {
    props.onChange({ ...props.value, ...patch });
  };
  return (
    <BuilderSection
      title="Calendar hint"
      description="When enabled, sends the hint for every event, whether or not it has a poll."
    >
      <Space direction="vertical" size="middle" className="full-width">
        <Checkbox
          checked={props.value.enabled}
          onChange={(event) => update({ enabled: event.target.checked })}
        >
          Send calendar hint
        </Checkbox>
        <BuilderTokenTemplateInput
          label="Hint template"
                  mentionSupport
          textPath={['calendar', 'hint', 'template']} value={props.value.template}
          variables={variables}
          conditionVariables={[...EVENT_SPAN_CONDITION_VARIABLES, ...variables]}
          preview={renderEventsTemplatePreview(props.value.template, props.profile, locale, props.calendar)}
          previewForConditions={(conditions, values) => eventTemplatePreviewScenario(props.profile, eventPreviewPresence(conditions, values), locale, props.calendar)}
          multiline
          onChange={(template) => update({ template })}
        />
      </Space>
    </BuilderSection>
  );
}

function controlById(controls: ControlValueResponse[], id: string): ControlValueResponse | undefined {
  return controls.find((control) => control.descriptor.id === id);
}

interface SendGroupHistoryGroupOption {
  value: string;
  label: string;
  reference: string;
  searchText: string;
}

function configStringArray(value: unknown): string[] {
  return uniqueStrings(asArray(value).map((item) => stringValue(item).trim()).filter(Boolean));
}

function sendGroupHistoryFormats(value: unknown): string[] {
  const formats = configStringArray(value).filter((format) => SEND_GROUP_HISTORY_FORMAT_VALUES.has(format));
  return formats.length > 0 ? formats : ['pdf'];
}

function configPositiveNumberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) && value > 0 ? Math.trunc(value) : null;
}

function numberOrNull(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}

function sendGroupHistoryGroupOptions(groups: JsonRecord[], selectedChatIds: string[]): SendGroupHistoryGroupOption[] {
  const options = groups
    .map((group) => {
      const chatId = stringValue(group.chatId);
      if (!chatId) {
        return undefined;
      }
      const label = stringValue(group.displayName, chatId);
      return {
        value: chatId,
        label,
        reference: chatId,
        searchText: `${label} ${chatId}`.trim()
      };
    })
    .filter((option): option is SendGroupHistoryGroupOption => Boolean(option));
  const available = new Set(options.map((option) => option.value));
  for (const chatId of selectedChatIds) {
    if (!available.has(chatId)) {
      options.push({
        value: chatId,
        label: chatId,
        reference: 'Saved exemption outside current affected scope',
        searchText: chatId
      });
    }
  }
  return options;
}

function sendGroupHistoryFilteredGroups(groups: JsonRecord[], query: string): JsonRecord[] {
  const normalizedQuery = query.trim().toLowerCase();
  if (!normalizedQuery) {
    return groups;
  }
  return groups.filter((group) => {
    const chatId = stringValue(group.chatId);
    const displayName = stringValue(group.displayName, chatId);
    return `${displayName} ${chatId}`.toLowerCase().includes(normalizedQuery);
  });
}

function formatSendGroupHistoryBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) {
    return 'Unknown size';
  }
  const units = ['B', 'KiB', 'MiB', 'GiB'];
  let value = bytes;
  let unitIndex = 0;
  while (value >= 1024 && unitIndex < units.length - 1) {
    value /= 1024;
    unitIndex += 1;
  }
  const rounded = Number.isInteger(value) ? value.toFixed(0) : value.toFixed(1);
  return `${rounded} ${units[unitIndex]}`;
}

function renderSendGroupHistoryIntroPreview(template: string, groups: JsonRecord[],
  variables: BuilderTemplateVariable[], conditionVariables: TemplateConditionVariable[]): string {
  if (!template.trim()) {
    return 'No preview';
  }
  const groupDisplayName = groups
    .map((group) => stringValue(group.displayName))
    .find(Boolean) ?? 'Group name';
  try {
    const values = Object.fromEntries([...variables, ...conditionVariables].map(variable => [variable.token, variable.sampleValue ?? '']));
    values.groupDisplayName = groupDisplayName;
    values.hasGroupDisplayName = groups.some(group => stringValue(group.displayName)) ? 'true' : '';
    return `Preview: ${previewTemplateFragment(renderValueTemplate(template, {
      variables: [...variables, ...conditionVariables], activation: 'when-condition-used'
    }, { displayValues: values, conditionValues: { ...values, hasGroupDisplayName: Boolean(values.hasGroupDisplayName) } })) || 'No output'}`;
  } catch {
    return 'Preview unavailable until the template is valid';
  }
}

function eventProfiles(config: JsonRecord): JsonRecord[] {
  const profiles = asArray(config.eventProfiles).map(asRecord);
  return profiles.length ? profiles : [defaultEventProfile('event')];
}

function eventCalendarDrafts(config: JsonRecord): EventCalendarDraft[] {
  const calendars = asArray(config.calendars).map(asRecord)
    .map(eventCalendarDraftFromRecord)
    .filter((calendar) => calendar.id || calendar.label);
  return calendars.length ? calendars : [defaultEventCalendarDraft('events', 'Events')];
}

function eventCalendarDraftFromRecord(calendar: JsonRecord): EventCalendarDraft {
  const fallback = defaultEventCalendarDraft(stringValue(calendar.id, 'events'), stringValue(calendar.label, 'Events'));
  const publication = asRecord(calendar.publication);
  return {
    id: stringValue(calendar.id, fallback.id),
    label: stringValue(calendar.label, fallback.label),
    enabled: calendar.enabled !== false,
    directory: stringValue(calendar.directory, fallback.directory),
    subscriptionToken: stringValue(calendar.subscriptionToken, fallback.subscriptionToken),
    publication: {
      enabled: publication.enabled === true,
      endpointUrl: stringValue(publication.endpointUrl, fallback.publication.endpointUrl),
      secretFieldName: stringValue(publication.secretFieldName, fallback.publication.secretFieldName),
      feedId: stringValue(publication.feedId, fallback.publication.feedId),
      label: stringValue(publication.label, fallback.publication.label),
      calendarUrl: stringValue(publication.calendarUrl, fallback.publication.calendarUrl)
    }
  };
}

function eventCalendarRecordFromDraft(calendar: EventCalendarDraft): JsonRecord {
  validateEventCalendarDraft(calendar);
  return {
    id: calendar.id.trim(),
    label: calendar.label,
    enabled: calendar.enabled,
    directory: calendar.directory.trim() || 'calendar',
    subscriptionToken: calendar.subscriptionToken.trim(),
    publication: {
      enabled: calendar.publication.enabled,
      endpointUrl: calendar.publication.endpointUrl.trim(),
      secretFieldName: calendar.publication.secretFieldName.trim() || 'bot_secret',
      feedId: calendar.publication.feedId.trim(),
      label: calendar.publication.label,
      calendarUrl: calendar.publication.calendarUrl.trim()
    }
  };
}

function eventProfileDraftFromRecord(profile: JsonRecord): EventsProfileDraft {
  const fallback = defaultEventProfileDraft(stringValue(profile.id, 'event'));
  const poll = asRecord(profile.poll);
  const group = asRecord(profile.group);
  const eventGroupHint = asRecord(profile.eventGroupHint);
  const eventEditAnnouncement = asRecord(profile.eventEditAnnouncement);
  const startTimeAgreement = asRecord(profile.startTimeAgreement);
  const startTimeCandidates = asRecord(startTimeAgreement.candidateTimes);
  const location = asRecord(profile.location);
  const calendar = asRecord(profile.calendar);
  const calendarHint = asRecord(calendar.hint);
  const weather = asRecord(profile.weather);
  const questions = asArray(profile.questions)
    .map(asRecord)
    .map((question, index) => {
      const type = eventQuestionType(question.type);
      return {
        draftId: `question-card-${index + 1}`,
        key: stringValue(question.key),
        prompt: stringValue(question.prompt),
        type,
        required: question.required !== false,
        choices: type === 'choice'
          ? asArray(question.choices)
            .map(asRecord)
            .map((choice) => ({ id: stringValue(choice.id), label: stringValue(choice.label) }))
            .filter((choice) => choice.id || choice.label)
          : []
      };
    })
    .filter((question) => question.key || question.prompt);
  const responseClasses = asArray(poll.responseClasses)
    .map(asRecord)
    .map((responseClass, index) => ({
      draftId: `response-card-${index + 1}`,
      id: stringValue(responseClass.id),
      label: stringValue(responseClass.label),
      includeInEventGroup: responseClass.includeInEventGroup === true,
      includeInAttendanceCount: responseClass.includeInAttendanceCount === true
    }))
    .filter((responseClass) => responseClass.id || responseClass.label);
  const defaultResponseClassId = stringValue(responseClasses[0]?.id, fallback.poll.responseClasses[0]?.id);
  const options = asArray(poll.options)
    .map(asRecord)
    .map((option, index) => ({
      draftId: `option-card-${index + 1}`,
      id: stringValue(option.id),
      label: stringValue(option.label),
      responseClassId: stringValue(option.responseClassId, defaultResponseClassId)
    }))
    .filter((option) => option.id || option.label);
  return {
    id: stringValue(profile.id, 'event'),
    label: stringValue(profile.label, 'Event'),
    permissionSuffix: eventProfilePermissionSuffix(profile),
    allowScopeMemberCreation: profile.allowScopeMemberCreation === true,
    announcementGroupWid: stringValue(profile.announcementGroupWid),
    optionalPromptSuffix: stringValue(profile.optionalPromptSuffix, fallback.optionalPromptSuffix),
    startsAtDateQuestionKey: stringValue(profile.startsAtDateQuestionKey, 'startDate'),
    startsAtTimeQuestionKey: stringValue(profile.startsAtTimeQuestionKey, 'startTime'),
    startTimeAgreement: {
      enabled: startTimeAgreement.enabled === true,
      voterDisclosure: startTimeAgreement.voterDisclosure === 'hidden' ? 'hidden' : 'named',
      bandVotingWindowMinutes: Number(startTimeAgreement.bandVotingWindowMinutes ?? fallback.startTimeAgreement.bandVotingWindowMinutes),
      exactTimeVotingWindowMinutes: Number(startTimeAgreement.exactTimeVotingWindowMinutes ?? fallback.startTimeAgreement.exactTimeVotingWindowMinutes),
      candidateTimes: {
        morning: stringListOrFallback(startTimeCandidates.morning, fallback.startTimeAgreement.candidateTimes.morning),
        afternoon: stringListOrFallback(startTimeCandidates.afternoon, fallback.startTimeAgreement.candidateTimes.afternoon),
        evening: stringListOrFallback(startTimeCandidates.evening, fallback.startTimeAgreement.candidateTimes.evening)
      }
    },
    location: {
      source: location.source === 'fixed' ? 'fixed' : 'question',
      questionKey: stringValue(location.questionKey, fallback.location.questionKey),
      label: stringValue(location.label, fallback.location.label),
      latitude: numberOrNull(location.latitude),
      longitude: numberOrNull(location.longitude),
      timezone: stringValue(location.timezone, fallback.location.timezone)
    },
    questions: questions.length ? questions : fallback.questions,
    poll: {
      titleTemplate: stringValue(poll.titleTemplate, fallback.poll.titleTemplate),
      responseClasses: responseClasses.length ? responseClasses : fallback.poll.responseClasses,
      options: options.length ? options : fallback.poll.options,
      allowMultipleAnswers: poll.allowMultipleAnswers === true,
      closeOffsetHoursBeforeStart: Number(poll.closeOffsetHoursBeforeStart ?? fallback.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: stringValue(group.titleTemplate, fallback.group.titleTemplate),
      cleanupOffsetHoursAfterEnd: Number(group.cleanupOffsetHoursAfterEnd ?? group.cleanupOffsetHoursAfterStart ?? fallback.group.cleanupOffsetHoursAfterEnd)
    },
    eventGroupHint: {
      template: stringValue(eventGroupHint.template, fallback.eventGroupHint.template),
      sendForUnplannedEvents: eventGroupHint.sendForUnplannedEvents !== false,
      sendForPlannedEvents: eventGroupHint.sendForPlannedEvents === true,
      sendForAdoptedEvents: eventGroupHint.sendForAdoptedEvents === true
    },
    eventEditAnnouncement: {
      enabled: eventEditAnnouncement.enabled === true,
      template: stringValue(eventEditAnnouncement.template, fallback.eventEditAnnouncement.template)
    },
    calendar: {
      calendarId: stringValue(calendar.calendarId, fallback.calendar.calendarId),
      durationMinutes: Number(calendar.durationMinutes ?? fallback.calendar.durationMinutes),
      titleTemplate: stringValue(calendar.titleTemplate, fallback.calendar.titleTemplate),
      descriptionTemplate: stringValue(calendar.descriptionTemplate, fallback.calendar.descriptionTemplate),
      hint: {
        enabled: typeof calendarHint.enabled === 'boolean'
          ? calendarHint.enabled
          : calendarHint.sendOnPollPublished === true || calendarHint.sendOnUnplannedCreated === true,
        template: stringValue(calendarHint.template, fallback.calendar.hint.template)
      }
    },
    weather: {
      enabled: weather.enabled === true,
      sendOnPollClose: weather.sendOnPollClose !== false,
      sendDaily: weather.sendDaily === true,
      sendAtLocalTime: stringValue(weather.sendAtLocalTime, fallback.weather.sendAtLocalTime),
      template: stringValue(weather.template, fallback.weather.template)
    }
  };
}

function eventProfileRecordFromDraft(draft: EventsProfileDraft, calendarIds = new Set<string>(['events'])): JsonRecord {
  const id = draft.id.trim();
  const label = draft.label;
  const permissionSuffix = (draft.permissionSuffix.trim() || id).trim();
  const optionalPromptSuffix = authoredEventText(draft.optionalPromptSuffix);
  const pollTitleTemplate = authoredEventText(draft.poll.titleTemplate);
  const groupTitleTemplate = authoredEventText(draft.group.titleTemplate);
  const eventGroupHintTemplate = authoredEventText(draft.eventGroupHint.template);
  const eventEditAnnouncementTemplate = authoredEventText(draft.eventEditAnnouncement.template);
  const calendarTitleTemplate = authoredEventText(draft.calendar.titleTemplate);
  const calendarDescriptionTemplate = authoredEventText(draft.calendar.descriptionTemplate);
  const calendarHintTemplate = authoredEventText(draft.calendar.hint.template);
  const weatherTemplate = authoredEventText(draft.weather.template);
  const questions = draft.questions.map((question) => ({
    draftId: question.draftId,
    key: question.key.trim(),
    prompt: question.prompt,
    type: question.type,
    required: question.required,
    choices: question.type === 'choice'
      ? question.choices.map((choice) => ({
        id: choice.id.trim(),
        label: choice.label
      })).filter((choice) => choice.id || choice.label)
      : []
  })).filter((question) => question.key || question.prompt);
  const storedQuestions = questions.map((question) => {
    const { choices, draftId: _draftId, ...baseQuestion } = question;
    return question.type === 'choice' ? { ...baseQuestion, choices } : baseQuestion;
  });
  const responseClasses = draft.poll.responseClasses.map((responseClass) => ({
    draftId: responseClass.draftId,
    id: responseClass.id.trim(),
    label: responseClass.label,
    includeInEventGroup: responseClass.includeInEventGroup,
    includeInAttendanceCount: responseClass.includeInAttendanceCount
  })).filter((responseClass) => responseClass.id || responseClass.label);
  const storedResponseClasses = responseClasses.map((responseClass) => {
    const { draftId: _draftId, ...storedResponseClass } = responseClass;
    return storedResponseClass;
  });
  const responseClassIds = new Set(responseClasses.map((responseClass) => responseClass.id));
  const options = draft.poll.options.map((option) => ({
    draftId: option.draftId,
    id: option.id.trim(),
    label: option.label,
    responseClassId: option.responseClassId.trim()
  })).filter((option) => option.id || option.label);
  const storedOptions = options.map((option) => {
    const { draftId: _draftId, ...storedOption } = option;
    return storedOption;
  });
  validateEventProfileDraft({
    id,
    label,
    permissionSuffix,
    allowScopeMemberCreation: draft.allowScopeMemberCreation,
    announcementGroupWid: draft.announcementGroupWid.trim(),
    optionalPromptSuffix,
    startsAtDateQuestionKey: draft.startsAtDateQuestionKey.trim(),
    startsAtTimeQuestionKey: draft.startsAtTimeQuestionKey.trim(),
    startTimeAgreement: {
      ...draft.startTimeAgreement,
      bandVotingWindowMinutes: Number(draft.startTimeAgreement.bandVotingWindowMinutes),
      exactTimeVotingWindowMinutes: Number(draft.startTimeAgreement.exactTimeVotingWindowMinutes),
      candidateTimes: {
        morning: uniqueStrings(draft.startTimeAgreement.candidateTimes.morning),
        afternoon: uniqueStrings(draft.startTimeAgreement.candidateTimes.afternoon),
        evening: uniqueStrings(draft.startTimeAgreement.candidateTimes.evening)
      }
    },
    location: {
      ...draft.location,
      questionKey: draft.location.questionKey.trim(),
      label: draft.location.label,
      timezone: draft.location.timezone.trim()
    },
    questions,
    poll: {
      ...draft.poll,
      titleTemplate: pollTitleTemplate,
      responseClasses,
      options,
      closeOffsetHoursBeforeStart: Number(draft.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: groupTitleTemplate,
      cleanupOffsetHoursAfterEnd: Number(draft.group.cleanupOffsetHoursAfterEnd)
    },
    eventGroupHint: {
      template: eventGroupHintTemplate,
      sendForUnplannedEvents: draft.eventGroupHint.sendForUnplannedEvents,
      sendForPlannedEvents: draft.eventGroupHint.sendForPlannedEvents,
      sendForAdoptedEvents: draft.eventGroupHint.sendForAdoptedEvents
    },
    eventEditAnnouncement: {
      enabled: draft.eventEditAnnouncement.enabled,
      template: eventEditAnnouncementTemplate
    },
    calendar: {
      calendarId: draft.calendar.calendarId.trim(),
      durationMinutes: Number(draft.calendar.durationMinutes),
      titleTemplate: calendarTitleTemplate,
      descriptionTemplate: calendarDescriptionTemplate,
      hint: {
        enabled: draft.calendar.hint.enabled,
        template: calendarHintTemplate
      }
    },
    weather: {
      enabled: draft.weather.enabled,
      sendOnPollClose: draft.weather.sendOnPollClose,
      sendDaily: draft.weather.sendDaily,
      sendAtLocalTime: draft.weather.sendAtLocalTime.trim(),
      template: weatherTemplate
    }
  }, responseClassIds, calendarIds);
  const calendar: JsonRecord = {
    calendarId: draft.calendar.calendarId.trim(),
    durationMinutes: Number(draft.calendar.durationMinutes),
    titleTemplate: calendarTitleTemplate
  };
  if (calendarDescriptionTemplate) {
    calendar.descriptionTemplate = calendarDescriptionTemplate;
  }
  calendar.hint = {
    enabled: draft.calendar.hint.enabled,
    template: calendarHintTemplate
  };
  const record: JsonRecord = {
    id,
    label,
    permissionSuffix,
    allowScopeMemberCreation: draft.allowScopeMemberCreation,
    ...(draft.announcementGroupWid.trim() ? { announcementGroupWid: draft.announcementGroupWid.trim() } : {}),
    optionalPromptSuffix,
    startsAtDateQuestionKey: draft.startsAtDateQuestionKey.trim(),
    startsAtTimeQuestionKey: draft.startsAtTimeQuestionKey.trim(),
    startTimeAgreement: {
      enabled: draft.startTimeAgreement.enabled,
      voterDisclosure: draft.startTimeAgreement.voterDisclosure,
      bandVotingWindowMinutes: Number(draft.startTimeAgreement.bandVotingWindowMinutes),
      exactTimeVotingWindowMinutes: Number(draft.startTimeAgreement.exactTimeVotingWindowMinutes),
      candidateTimes: {
        morning: uniqueStrings(draft.startTimeAgreement.candidateTimes.morning),
        afternoon: uniqueStrings(draft.startTimeAgreement.candidateTimes.afternoon),
        evening: uniqueStrings(draft.startTimeAgreement.candidateTimes.evening)
      }
    },
    location: draft.location.source === 'fixed'
      ? {
          source: 'fixed',
          label: draft.location.label,
          latitude: draft.location.latitude,
          longitude: draft.location.longitude,
          timezone: draft.location.timezone.trim()
        }
      : {
          source: 'question',
          questionKey: draft.location.questionKey.trim()
        },
    questions: storedQuestions,
    poll: {
      titleTemplate: pollTitleTemplate,
      responseClasses: storedResponseClasses,
      options: storedOptions,
      allowMultipleAnswers: draft.poll.allowMultipleAnswers,
      closeOffsetHoursBeforeStart: Number(draft.poll.closeOffsetHoursBeforeStart)
    },
    group: {
      titleTemplate: groupTitleTemplate,
      cleanupOffsetHoursAfterEnd: Number(draft.group.cleanupOffsetHoursAfterEnd)
    },
    eventGroupHint: {
      template: eventGroupHintTemplate,
      sendForUnplannedEvents: draft.eventGroupHint.sendForUnplannedEvents,
      sendForPlannedEvents: draft.eventGroupHint.sendForPlannedEvents,
      sendForAdoptedEvents: draft.eventGroupHint.sendForAdoptedEvents
    },
    eventEditAnnouncement: {
      enabled: draft.eventEditAnnouncement.enabled,
      template: eventEditAnnouncementTemplate
    },
    calendar
  };
  record.weather = {
    enabled: draft.weather.enabled,
    sendOnPollClose: draft.weather.sendOnPollClose,
    sendDaily: draft.weather.sendDaily,
    sendAtLocalTime: draft.weather.sendAtLocalTime.trim(),
    template: weatherTemplate
  };
  return record;
}

function authoredEventText(value: string): string {
  return value.trim() ? value : '';
}

function defaultEventProfileDraft(id: string): EventsProfileDraft {
  return {
    id,
    label: 'Event',
    permissionSuffix: id,
    allowScopeMemberCreation: false,
    announcementGroupWid: '',
    optionalPromptSuffix: '',
    startsAtDateQuestionKey: 'startDate',
    startsAtTimeQuestionKey: 'startTime',
    startTimeAgreement: {
      enabled: false,
      voterDisclosure: 'named',
      bandVotingWindowMinutes: 60,
      exactTimeVotingWindowMinutes: 60,
      candidateTimes: {
        morning: ['06:00', '06:30', '07:00', '07:30', '08:00', '08:30', '09:00', '09:30', '10:00', '10:30', '11:00', '11:30'],
        afternoon: ['12:00', '12:30', '13:00', '13:30', '14:00', '14:30', '15:00', '15:30', '16:00', '16:30', '17:00', '17:30'],
        evening: ['18:00', '18:30', '19:00', '19:30', '20:00', '20:30', '21:00', '21:30', '22:00', '22:30', '23:00', '23:30']
      }
    },
    location: {
      source: 'question',
      questionKey: 'place',
      label: '',
      latitude: null,
      longitude: null,
      timezone: ''
    },
    questions: [
      { draftId: 'question-card-1', key: 'startDate', prompt: 'Date', type: 'date', required: true, choices: [] },
      { draftId: 'question-card-2', key: 'startTime', prompt: 'Time', type: 'time', required: true, choices: [] },
      { draftId: 'question-card-3', key: 'place', prompt: 'Where', type: 'text', required: true, choices: [] }
    ],
    poll: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      responseClasses: [{ draftId: 'response-card-1', id: 'going', label: 'Going', includeInEventGroup: true, includeInAttendanceCount: true }],
      options: [{ draftId: 'option-card-1', id: 'going', label: 'Going', responseClassId: 'going' }],
      allowMultipleAnswers: false,
      closeOffsetHoursBeforeStart: 8
    },
    group: {
      titleTemplate: '{profileLabel}: {weekday}, {dd}-{mm}-{yy}',
      cleanupOffsetHoursAfterEnd: 48
    },
    eventGroupHint: {
      template: '{creatorDisplayName} created {groupDisplayName}. Tap this link to join: {groupJoinUrl}',
      sendForUnplannedEvents: true,
      sendForPlannedEvents: false,
      sendForAdoptedEvents: false
    },
    eventEditAnnouncement: {
      enabled: false,
      template: '{editorDisplayName} updated the event: {groupDisplayName}'
    },
    calendar: {
      calendarId: 'events',
      durationMinutes: 240,
      titleTemplate: '{style} in {place}',
      descriptionTemplate: '',
      hint: {
        enabled: false,
        template: DEFAULT_EVENTS_CALENDAR_HINT_TEMPLATE
      }
    },
    weather: {
      enabled: false,
      sendOnPollClose: true,
      sendDaily: false,
      sendAtLocalTime: '07:00',
      template: DEFAULT_EVENTS_WEATHER_TEMPLATE
    }
  };
}

function defaultEventProfile(id: string): JsonRecord {
  return eventProfileRecordFromDraft(defaultEventProfileDraft(id));
}

function defaultEventCalendarDraft(id: string, label: string): EventCalendarDraft {
  return {
    id: normalizeCalendarId(id),
    label: label.trim() || 'Calendar',
    enabled: true,
    directory: 'calendar',
    subscriptionToken: '',
    publication: {
      enabled: false,
      endpointUrl: '',
      secretFieldName: 'bot_secret',
      feedId: '',
      label: '',
      calendarUrl: ''
    }
  };
}

function upsertProfile(profiles: JsonRecord[], previousId: string, profile: JsonRecord): JsonRecord[] {
  const index = profiles.findIndex((candidate) => stringValue(candidate.id) === previousId);
  if (index === -1) return [...profiles, profile];
  return profiles.map((candidate, candidateIndex) => candidateIndex === index ? profile : candidate);
}

function uniqueCalendarId(calendars: EventCalendarDraft[], base: string): string {
  const used = new Set(calendars.map((calendar) => calendar.id));
  const normalizedBase = normalizeCalendarId(base || 'calendar');
  let index = calendars.length + 1;
  let candidate = normalizedBase;
  while (used.has(candidate)) {
    candidate = `${normalizedBase}-${index}`;
    index += 1;
  }
  return candidate;
}

function normalizeCalendarId(input: string): string {
  const normalized = input.trim().toLowerCase().replace(/[^a-z0-9-]+/g, '-').replace(/^-+|-+$/g, '').replace(/-+/g, '-');
  if (/^[a-z][a-z0-9-]*$/.test(normalized)) {
    return normalized;
  }
  return 'calendar';
}

function uniqueProfileId(profiles: JsonRecord[], base: string): string {
  const used = new Set(profiles.map((profile) => stringValue(profile.id)));
  let index = profiles.length + 1;
  let candidate = `${base}-${index}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `${base}-${index}`;
  }
  return candidate;
}

function eventProfileLabel(profile: JsonRecord): string {
  return [profile.label ?? profile.id, profile.id].filter(Boolean).map(String).join(' / ');
}

function eventProfilePermissionSuffix(profile: JsonRecord): string {
  const suffix = stringValue(profile.permissionSuffix).trim();
  if (suffix) {
    return suffix;
  }
  const legacyPermission = stringValue(profile.permission).trim();
  if (legacyPermission.startsWith(EVENT_CREATE_PERMISSION_PREFIX)) {
    return legacyPermission.slice(EVENT_CREATE_PERMISSION_PREFIX.length);
  }
  return stringValue(profile.id, 'event');
}

function eventProfilePermissionAction(profile: JsonRecord): string {
  return `${EVENT_CREATE_PERMISSION_PREFIX}${eventProfilePermissionSuffix(profile) || stringValue(profile.id, 'event')}`;
}

function eventProfilePermissionActionFromDraft(draft: EventsProfileDraft): string {
  const suffix = (draft.permissionSuffix.trim() || draft.id.trim() || 'event').trim();
  return `${EVENT_CREATE_PERMISSION_PREFIX}${suffix}`;
}

function eventPermissionAccounts(inventory: JsonRecord, overrides: JsonRecord[], scopeId: string): JsonRecord[] {
  const rows = new Map<string, JsonRecord>();
  for (const account of asArray(inventory.rows).map(asRecord)) {
    const identityId = eventAccountIdentityId(account);
    const inScope = asArray(account.scopesAndRoles)
      .map(asRecord)
      .some((scope) => stringValue(scope.scopeId) === scopeId);
    if (identityId && inScope) {
      mergeEventPermissionAccount(rows, account);
    }
  }
  for (const override of overrides) {
    const identityId = stringValue(override.principalIdentityId);
    if (identityId) {
      mergeEventPermissionAccount(rows, {
        identityId,
        wid: override.principalWid,
        displayName: override.principalDisplayName,
        scopesAndRoles: [{ scopeId }]
      });
    }
  }
  return [...rows.values()].sort((left, right) =>
    eventAccountLabel(left).localeCompare(eventAccountLabel(right)) ||
    eventAccountWid(left).localeCompare(eventAccountWid(right))
  );
}

function mergeEventPermissionAccount(rows: Map<string, JsonRecord>, account: JsonRecord): void {
  const identityId = eventAccountIdentityId(account);
  if (!identityId) {
    return;
  }
  const existing = rows.get(identityId);
  if (!existing) {
    rows.set(identityId, {
      ...account,
      identityId
    });
    return;
  }
  rows.set(identityId, {
    ...existing,
    identityId,
    displayName: stringValue(existing.displayName) || stringValue(account.displayName),
    principalDisplayName: stringValue(existing.principalDisplayName) || stringValue(account.principalDisplayName),
    wid: stringValue(existing.wid) || stringValue(account.wid),
    lid: stringValue(existing.lid) || stringValue(account.lid),
    scopesAndRoles: [...asArray(existing.scopesAndRoles), ...asArray(account.scopesAndRoles)]
  });
}

function eventAccountWid(account: JsonRecord): string {
  return stringValue(account.wid);
}

function eventAccountIdentityId(account: JsonRecord): string {
  return stringValue(account.identityId ?? account.principalIdentityId);
}

function eventAccountReferenceAddresses(account: JsonRecord): string[] {
  return uniqueStrings([
    stringValue(account.wid),
    stringValue(account.lid)
  ]);
}

function eventAccountLabel(account: JsonRecord): string {
  const displayName = readableDisplayNameForRecord(account);
  if (displayName) {
    return displayName;
  }
  const phone = /^(\d{6,15})(?::\d+)?@(s\.whatsapp\.net|c\.us)$/.exec(eventAccountWid(account))?.[1];
  if (phone) return `+${phone}`;
  const fallback = displayNameForRecord(account, 'Unknown person');
  return /@(lid|s\.whatsapp\.net|c\.us)$/.test(fallback) ? 'Unknown person' : fallback;
}

function eventAccountSelectLabel(account: JsonRecord): string {
  const label = eventAccountLabel(account);
  // People see a phone number, never a raw WhatsApp address; search still matches the addresses.
  const phone = eventAccountReferenceAddresses(account).map(address => /^(\d{6,15})(?::\d+)?@(s\.whatsapp\.net|c\.us)$/.exec(address)?.[1]).find(Boolean);
  const reference = phone ? `+${phone}` : '';
  return reference && reference !== label && !label.includes(reference) ? `${label} (${reference})` : label;
}

function eventAccountSearchText(account: JsonRecord): string {
  return [eventAccountLabel(account), eventAccountSelectLabel(account), ...eventAccountReferenceAddresses(account)].join(' ');
}

function eventPermissionSelection(action: string, accounts: JsonRecord[], overrides: JsonRecord[]): string[] {
  const allowedIdentityIds = new Set(overrides
    .filter((override) =>
      stringValue(override.effect) === 'ALLOW' &&
      stringValue(override.permissionAction) === action &&
      permissionOverrideIsActive(override)
    )
    .map((override) => stringValue(override.principalIdentityId))
    .filter(Boolean));
  return accounts
    .map(eventAccountIdentityId)
    .filter((identityId) => allowedIdentityIds.has(identityId))
    .filter(Boolean)
    .sort();
}

function permissionOverrideIsActive(override: JsonRecord): boolean {
  const expiresAt = stringValue(override.expiresAt);
  return !expiresAt || Date.parse(expiresAt) > Date.now();
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.map((value) => value.trim()).filter(Boolean))];
}

function stringListOrFallback(value: unknown, fallback: string[]): string[] {
  return Array.isArray(value)
    ? value.map(String).map((item) => item.trim()).filter(Boolean)
    : [...fallback];
}

function eventQuestionType(value: unknown): EventQuestionType {
  return value === 'date' || value === 'time' || value === 'choice' ? value : 'text';
}

function eventQuestionLabel(question: EventsQuestionDraft, renderedPrompt?: string | undefined): string {
  const label = renderedPrompt || question.prompt || question.key || 'Answer';
  return question.required ? `${label} *` : label;
}

function eventAdoptionPriorAnswerValues(
  profile: EventsProfileDraft,
  answers: Record<string, string>,
  endExclusive: number
): Record<string, string> {
  const values: Record<string, string> = {};
  profile.questions.slice(0, endExclusive).forEach((question, questionIndex) => {
    const raw = answers[question.key]?.trim() ?? '';
    if (!raw) return;
    if (question.type !== 'choice') {
      values[question.key] = raw;
      return;
    }
    const allowedTokens = profile.questions.slice(0, questionIndex).map((candidate) => candidate.key);
    const choice = question.choices.find((candidate) =>
      candidate.id === raw
      || candidate.label === raw
      || renderEventAdoptionText(candidate.label, allowedTokens, values, profile, answers) === raw
    );
    values[question.key] = choice
      ? renderEventAdoptionText(choice.label, allowedTokens, values, profile, answers) || raw
      : raw;
  });
  return values;
}

interface EventAdoptionQuestionPresentation {
  prompt: string;
  choiceLabels: Map<string, string>;
  issues: string[];
}

function eventAdoptionQuestionPresentation(
  profile: EventsProfileDraft,
  answers: Record<string, string>,
  questionIndex: number
): EventAdoptionQuestionPresentation {
  const question = profile.questions[questionIndex];
  if (!question) {
    return { prompt: 'Answer', choiceLabels: new Map(), issues: ['Question configuration is unavailable.'] };
  }
  const allowedTokens = profile.questions.slice(0, questionIndex).map((candidate) => candidate.key);
  const values = eventAdoptionPriorAnswerValues(profile, answers, questionIndex);
  const issues: string[] = [];
  const prompt = strictEventAdoptionText(
    question.prompt,
    allowedTokens,
    values,
    `questions.${question.key}.prompt`,
    issues,
    'Prompt', profile, answers, question.type !== 'choice'
  ) || question.key || 'Answer';
  const choiceLabels = new Map<string, string>();
  for (const choice of question.choices) {
    const label = strictEventAdoptionText(
      choice.label,
      allowedTokens,
      values,
      `questions.${question.key}.choices.${choice.id}.label`,
      issues,
      `Choice ${choice.id}`, profile, answers
    ) || choice.id;
    choiceLabels.set(choice.id, label);
  }
  const normalizedLabels = [...choiceLabels.values()].map((label) => label.toLowerCase());
  if (new Set(normalizedLabels).size !== normalizedLabels.length) {
    issues.push('Choice labels resolve to duplicate text with these answers.');
  }
  return { prompt, choiceLabels, issues };
}

function eventAdoptionTemplateIssues(
  profile: EventsProfileDraft,
  answers: Record<string, string>
): string[] {
  return profile.questions.flatMap((question, questionIndex) =>
    eventAdoptionQuestionPresentation(profile, answers, questionIndex).issues
      .map((issue) => `Question ${question.key}: ${issue}`)
  );
}

function strictEventAdoptionText(
  source: string,
  allowedTokens: string[],
  values: Record<string, string>,
  field: string,
  issues: string[],
  label: string, profile: EventsProfileDraft, rawValues: Record<string, string>, body = false
): string {
  try {
    return renderAdoptionValueTemplate(source, allowedTokens, values, profile, rawValues, body);
  } catch (error) {
    issues.push(`${label} ${eventAdoptionTemplateErrorText(error)}.`);
    return '';
  }
}

function eventAdoptionTemplateErrorText(error: unknown): string {
  if (!(error instanceof EventConditionalTextConfigurationError)) {
    return 'has an invalid conditional template';
  }
  switch (error.code) {
    case 'rendered-empty':
      return 'resolves to no text with these answers';
    case 'rendered-too-long':
      return 'is too long after rendering';
    case 'duplicate-rendered-values':
      return 'resolves to duplicate text';
    default:
      return 'has an invalid conditional template';
  }
}

function renderAdoptionValueTemplate(source: string, allowedTokens: string[], values: Record<string, string>, profile: EventsProfileDraft, rawValues: Record<string, string>, body = false): string {
  const variables = eventQuestionTemplateVariables(profile.questions).filter(field => allowedTokens.includes(field.token));
  return previewTemplateFragment(renderValueTemplate(source, { variables, activation: 'when-used', ...(body ? { mentions: EVENT_BODY_MENTIONS } : {}) }, { displayValues: values, conditionValues: rawValues })).trim();
}
function renderEventAdoptionText(source: string, allowedTokens: string[], values: Record<string, string>, profile: EventsProfileDraft, rawValues: Record<string, string>): string {
  try { return renderAdoptionValueTemplate(source, allowedTokens, values, profile, rawValues); } catch { return ''; }
}

function reconcileAdoptionAnswers(current: Record<string, string>, profile: EventsProfileDraft | undefined): Record<string, string> {
  if (!profile) {
    return {};
  }
  const next: Record<string, string> = {};
  for (const question of profile.questions) {
    if (!question.key) {
      continue;
    }
    if (Object.hasOwn(current, question.key)) {
      next[question.key] = stringValue(current[question.key]);
    } else if (question.type === 'choice' && question.required) {
      next[question.key] = stringValue(question.choices[0]?.id);
    } else {
      next[question.key] = '';
    }
  }
  return next;
}

function defaultQuestionChoices(): EventsQuestionChoiceDraft[] {
  return [
    { id: 'yes', label: 'Yes' },
    { id: 'no', label: 'No' }
  ];
}

function reconcileEventQuestionReferences(current: EventsProfileDraft, questions: EventsQuestionDraft[]): EventsProfileDraft {
  const questionKeys = new Set(questions.map((question) => question.key).filter(Boolean));
  const locationQuestionKeys = new Set(
    questions
      .filter((question) => question.type === 'text' || question.type === 'choice')
      .map((question) => question.key)
      .filter(Boolean)
  );
  const firstDate = questions.find((question) => question.type === 'date')?.key ?? '';
  const firstTime = questions.find((question) => question.type === 'time')?.key ?? '';
  const firstLocationQuestion = questions.find(
    (question) => question.type === 'text' || question.type === 'choice'
  )?.key ?? '';
  return {
    ...current,
    questions,
    startsAtDateQuestionKey: questionKeys.has(current.startsAtDateQuestionKey) ? current.startsAtDateQuestionKey : firstDate,
    startsAtTimeQuestionKey: questionKeys.has(current.startsAtTimeQuestionKey) ? current.startsAtTimeQuestionKey : firstTime,
    location: current.location.source === 'question'
      ? {
          ...current.location,
          questionKey: current.location.questionKey && locationQuestionKeys.has(current.location.questionKey)
            ? current.location.questionKey
            : firstLocationQuestion
        }
      : current.location
  };
}

const EVENT_BODY_MENTIONS: TemplateMentionCapabilities = { people: true, groups: true, all: true,
  targets: [{ id: 'creator', label: 'Event creator' }, { id: 'currentGroup', label: 'Current group' }] };
const EVENT_NUMERIC_TOKENS = new Set(['temperatureMax', 'temperatureMin', 'precipitation', 'precipitationProbability', 'windSpeed', 'windGust', 'windDirection', 'weatherCode']);
function typedEventFields(fields: BuilderTemplateVariable[]): BuilderTemplateVariable[] {
  return fields.map(field => ({ ...field, valueType: field.valueType ?? (EVENT_NUMERIC_TOKENS.has(field.token) ? 'number' : 'text'),
    ...(EVENT_NUMERIC_TOKENS.has(field.token) ? { conditionSampleValue: 20 } : {}) }));
}

function eventPreviewPresence(conditions: Readonly<Record<string, boolean>>, values?: Readonly<Record<string, string | number | boolean | undefined>>) {
  return { ...conditions, ...(!Object.hasOwn(conditions, 'isMultiDay') && Object.hasOwn(conditions, 'spanKind')
    ? { isMultiDay: values?.spanKind === 'multi_day' } : {}) };
}

function eventsTemplateVariables(profile: EventsProfileDraft, locale = 'en'): BuilderTemplateVariable[] {
  const questionVariables = eventQuestionTemplateVariables(profile.questions);
  const samples = eventTemplatePreviewValues(profile, false, locale);
  return [...questionVariables, ...EVENTS_PROFILE_TEMPLATE_TOKENS, ...EVENTS_DATE_TEMPLATE_TOKENS, ...EVENT_SPAN_TEMPLATE_VARIABLES]
    .map((variable) => ({ ...variable, sampleValue: samples[variable.token] ?? variable.label }));
}

function eventQuestionTemplateVariables(questions: EventsQuestionDraft[]): BuilderTemplateVariable[] {
  return questions
    .filter((question) => /^[A-Za-z][A-Za-z0-9_-]*$/.test(question.key))
    .map((question) => ({
      token: question.key,
      label: question.prompt || question.key,
      valueType: question.type === 'choice' ? 'enum' : 'text',
      optional: !question.required,
      ...(question.type === 'choice' ? { options: question.choices.map(choice => ({ value: choice.id, label: choice.label })), conditionSampleValue: question.choices[0]?.id } : {}),
      sampleValue: question.type === 'date'
        ? '2026-08-23'
        : question.type === 'time'
          ? '17:00'
          : question.type === 'choice'
            ? question.choices[0]?.label || 'Choice'
            : 'Sample answer'
    }));
}

function eventOptionalPromptTemplateVariables(questions: EventsQuestionDraft[]): BuilderTemplateVariable[] {
  const firstOptionalQuestionIndex = questions.findIndex((question) => !question.required);
  return eventQuestionTemplateVariables(
    questions.slice(0, firstOptionalQuestionIndex < 0 ? questions.length : firstOptionalQuestionIndex)
  );
}

function eventPollOptionSelectOptions(options: EventsOptionDraft[]): StringListInputOption[] {
  const seen = new Set<string>();
  return options.flatMap((option) => {
    const value = option.id.trim();
    if (!value || seen.has(value)) {
      return [];
    }
    seen.add(value);
    const label = option.label.trim();
    return [{
      value,
      label: value,
      ...(label && label !== value ? { reference: label } : {}),
      searchText: `${value} ${label}`.trim()
    }];
  });
}

function eventPollCountingSelection(
  options: EventsOptionDraft[],
  responseClasses: EventsResponseClassDraft[],
  mode: 'going' | 'not-going'
): string[] {
  const responseClassById = new Map(responseClasses.map((responseClass) => [responseClass.id.trim(), responseClass]));
  return options.flatMap((option) => {
    const optionId = option.id.trim();
    const responseClass = responseClassById.get(option.responseClassId.trim());
    if (!optionId || !responseClass) {
      return [];
    }
    const matches = mode === 'going'
      ? responseClass.includeInEventGroup === true
      : responseClass.includeInEventGroup !== true && responseClass.includeInAttendanceCount !== true;
    return matches ? [optionId] : [];
  });
}

function ensureEventCountingResponseClasses(responseClasses: EventsResponseClassDraft[]): {
  responseClasses: EventsResponseClassDraft[];
  goingClassId: string;
  notGoingClassId: string;
} {
  const next = responseClasses.map((responseClass) => ({ ...responseClass }));
  let goingClass = next.find((responseClass) =>
    responseClass.id.trim() && responseClass.includeInEventGroup === true && responseClass.includeInAttendanceCount === true
  ) ?? next.find((responseClass) => responseClass.id.trim() && responseClass.includeInEventGroup === true);
  if (!goingClass) {
    goingClass = {
      draftId: uniqueDraftId(next, 'response-card', 'draftId'),
      id: uniqueResponseClassId(next, 'event_group_member'),
      label: 'Event group member',
      includeInEventGroup: true,
      includeInAttendanceCount: true
    };
    next.push(goingClass);
  }
  let notGoingClass = next.find((responseClass) =>
    responseClass.id.trim() && responseClass.includeInEventGroup !== true && responseClass.includeInAttendanceCount !== true
  );
  if (!notGoingClass) {
    notGoingClass = {
      draftId: uniqueDraftId(next, 'response-card', 'draftId'),
      id: uniqueResponseClassId(next, 'non_event_group_member'),
      label: 'Non event group member',
      includeInEventGroup: false,
      includeInAttendanceCount: false
    };
    next.push(notGoingClass);
  }
  return {
    responseClasses: next,
    goingClassId: goingClass.id.trim(),
    notGoingClassId: notGoingClass.id.trim()
  };
}

function uniqueResponseClassId(responseClasses: EventsResponseClassDraft[], preferred: string): string {
  const used = new Set(responseClasses.map((responseClass) => responseClass.id.trim()).filter(Boolean));
  let candidate = preferred;
  let index = 2;
  while (used.has(candidate)) {
    candidate = `${preferred}_${index}`;
    index += 1;
  }
  return candidate;
}

function uniqueDraftId<T>(items: T[], base: string, key: keyof T): string {
  const used = new Set(items.map((item) => stringValue(item[key])));
  let index = items.length + 1;
  let candidate = `${base}-${index}`;
  while (used.has(candidate)) {
    index += 1;
    candidate = `${base}-${index}`;
  }
  return candidate;
}

function validateEventProfileDraft(draft: EventsProfileDraft, responseClassIds: Set<string>, calendarIds: Set<string>): void {
  const validate = (label: string, source: string, tokens: Set<string>, activation: 'always' | 'when-used', body = false) => {
    const known = typedEventFields([...eventsTemplateVariables(draft), ...EVENT_SPAN_CONDITION_VARIABLES, ...EVENTS_WEATHER_TEMPLATE_TOKENS]);
    const fields: TemplateConditionVariable[] = [...tokens].map(token => known.find(field => field.token === token) ?? { token, label: token, valueType: 'text', optional: true });
    const issue = validateValueTemplate(source, { variables: fields, activation, ...(body ? { mentions: EVENT_BODY_MENTIONS } : {}) })[0];
    if (issue) throw new Error(`${label}: ${issue.message}`);
  };
  const validateEventsTemplateOrThrow = (label: string, source: string, tokens: Set<string>, body = false) => validate(label, source, tokens, 'always', body);
  const validateEventsConditionalTextOrThrow = (label: string, source: string, tokens: Set<string>, body = false) => validate(label, source, tokens, 'when-used', body);
  if (!/^[a-z][a-z0-9-]*$/.test(draft.id)) {
    throw new Error('Profile ID must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.');
  }
  if (draft.announcementGroupWid && !/^[^\s@]+@g\.us$/i.test(draft.announcementGroupWid)) {
    throw new Error('Announcement group override must be a WhatsApp group ID selected from the scoped community.');
  }
  if (!draft.label) {
    throw new Error('Profile label is required.');
  }
  if (draft.optionalPromptSuffix.length > 500) {
    throw new Error('Suffix for non-required questions must be 500 characters or fewer.');
  }
  if (!/^[a-z][a-z0-9-]*$/.test(draft.permissionSuffix)) {
    throw new Error('Permission suffix must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.');
  }
  if (!draft.questions.length) {
    throw new Error('Add at least one question.');
  }
  const questionKeys = new Set<string>();
  for (const question of draft.questions) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(question.key)) {
      throw new Error('Question keys must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!question.prompt) {
      throw new Error('Question prompts are required.');
    }
    validateEventsConditionalTextOrThrow('Question prompt', question.prompt, questionKeys, question.type !== 'choice');
    if (questionKeys.has(question.key)) {
      throw new Error('Question keys must be unique.');
    }
    if (question.type === 'choice') {
      if (!question.choices.length) {
        throw new Error('Closed questions require at least one answer choice.');
      }
      const choiceIds = new Set<string>();
      for (const choice of question.choices) {
        if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(choice.id)) {
          throw new Error('Answer choice IDs must start with a letter and contain only letters, numbers, underscores, and hyphens.');
        }
        if (!choice.label) {
          throw new Error('Answer choice labels are required.');
        }
        validateEventsConditionalTextOrThrow('Answer choice label', choice.label, questionKeys);
        if (choiceIds.has(choice.id)) {
          throw new Error('Answer choice IDs must be unique per question.');
        }
        choiceIds.add(choice.id);
      }
    }
    questionKeys.add(question.key);
  }
  const firstOptionalQuestionIndex = draft.questions.findIndex((question) => !question.required);
  const optionalSuffixTokens = new Set(
    draft.questions
      .slice(0, firstOptionalQuestionIndex < 0 ? draft.questions.length : firstOptionalQuestionIndex)
      .map((question) => question.key)
  );
  validateEventsConditionalTextOrThrow(
    'Optional question instruction',
    draft.optionalPromptSuffix,
    optionalSuffixTokens, !draft.questions.some(question => question.type === 'choice' && !question.required)
  );
  const startsAtDate = draft.questions.find((question) => question.key === draft.startsAtDateQuestionKey);
  if (!startsAtDate || startsAtDate.type !== 'date') {
    throw new Error('Date question must reference a date question.');
  }
  const startsAtTime = draft.questions.find((question) => question.key === draft.startsAtTimeQuestionKey);
  if (!startsAtTime || startsAtTime.type !== 'time') {
    throw new Error('Time question must reference a time question.');
  }
  if (draft.startTimeAgreement.enabled && startsAtTime.required) {
    throw new Error('Start-time agreement requires the selected time question to be optional.');
  }
  if (!Number.isInteger(draft.startTimeAgreement.bandVotingWindowMinutes)
    || draft.startTimeAgreement.bandVotingWindowMinutes < 1
    || draft.startTimeAgreement.bandVotingWindowMinutes > 1440) {
    throw new Error('Part-of-day voting window must be between 1 and 1440 minutes.');
  }
  if (!Number.isInteger(draft.startTimeAgreement.exactTimeVotingWindowMinutes)
    || draft.startTimeAgreement.exactTimeVotingWindowMinutes < 1
    || draft.startTimeAgreement.exactTimeVotingWindowMinutes > 1440) {
    throw new Error('Exact-time voting window must be between 1 and 1440 minutes.');
  }
  const allCandidateTimes: string[] = [];
  const candidateHourRanges = { morning: [6, 11], afternoon: [12, 17], evening: [18, 23] } as const;
  for (const [band, candidateTimes] of Object.entries(draft.startTimeAgreement.candidateTimes)) {
    if (candidateTimes.length < 1 || candidateTimes.length > 12) {
      throw new Error(`${band} must contain between 1 and 12 candidate times.`);
    }
    for (const candidateTime of candidateTimes) {
      if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(candidateTime)) {
        throw new Error(`Start-time candidate ${candidateTime} must use HH:mm in 24-hour time.`);
      }
      const range = candidateHourRanges[band as keyof typeof candidateHourRanges];
      const hour = Number(candidateTime.slice(0, 2));
      if (!range || hour < range[0] || hour > range[1]) {
        throw new Error(`${band} candidate ${candidateTime} is outside its part-of-day range.`);
      }
      allCandidateTimes.push(candidateTime);
    }
  }
  if (new Set(allCandidateTimes).size !== allCandidateTimes.length) {
    throw new Error('Start-time candidates must be unique across morning, afternoon, and evening.');
  }
  if (draft.location.source === 'question') {
    const locationQuestion = draft.questions.find((question) => question.key === draft.location.questionKey);
    if (!locationQuestion || (locationQuestion.type !== 'text' && locationQuestion.type !== 'choice')) {
      throw new Error('Event location must reference a text or choice question.');
    }
  } else {
    if (!draft.location.label.trim()) {
      throw new Error('Fixed event location label is required.');
    }
    if (draft.location.latitude === null || draft.location.latitude < -90 || draft.location.latitude > 90) {
      throw new Error('Event latitude must be between -90 and 90.');
    }
    if (draft.location.longitude === null || draft.location.longitude < -180 || draft.location.longitude > 180) {
      throw new Error('Event longitude must be between -180 and 180.');
    }
    if (!draft.location.timezone.trim()) {
      throw new Error('Event location timezone is required.');
    }
  }
  if (!draft.poll.titleTemplate.trim()) {
    throw new Error('Poll title template is required.');
  }
  if (!draft.group.titleTemplate.trim()) {
    throw new Error('Group title template is required.');
  }
  if (!draft.calendar.titleTemplate.trim()) {
    throw new Error('Calendar title template is required.');
  }
  if (!draft.eventGroupHint.template.trim()) {
    throw new Error('Event group hint template is required.');
  }
  if (!draft.eventEditAnnouncement.template.trim()) {
    throw new Error('Event edit announcement template is required.');
  }
  if (!draft.poll.responseClasses.length) {
    throw new Error('Add at least one response class.');
  }
  const seenResponseClasses = new Set<string>();
  for (const responseClass of draft.poll.responseClasses) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(responseClass.id)) {
      throw new Error('Response class IDs must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!responseClass.label) {
      throw new Error('Response class labels are required.');
    }
    if (seenResponseClasses.has(responseClass.id)) {
      throw new Error('Response class IDs must be unique.');
    }
    seenResponseClasses.add(responseClass.id);
  }
  if (!draft.poll.options.length) {
    throw new Error('Add at least one poll option.');
  }
  const seenOptions = new Set<string>();
  for (const option of draft.poll.options) {
    if (!/^[A-Za-z][A-Za-z0-9_-]*$/.test(option.id)) {
      throw new Error('Poll option IDs must start with a letter and contain only letters, numbers, underscores, and hyphens.');
    }
    if (!option.label) {
      throw new Error('Poll option labels are required.');
    }
    if (seenOptions.has(option.id)) {
      throw new Error('Poll option IDs must be unique.');
    }
    if (!responseClassIds.has(option.responseClassId)) {
      throw new Error('Each poll option must reference a response class.');
    }
    seenOptions.add(option.id);
  }
  if (!Number.isInteger(draft.poll.closeOffsetHoursBeforeStart) || draft.poll.closeOffsetHoursBeforeStart < 0 || draft.poll.closeOffsetHoursBeforeStart > 720) {
    throw new Error('Poll close offset must be between 0 and 720 hours.');
  }
  if (!Number.isInteger(draft.group.cleanupOffsetHoursAfterEnd) || draft.group.cleanupOffsetHoursAfterEnd < 0 || draft.group.cleanupOffsetHoursAfterEnd > 8760) {
    throw new Error('Cleanup offset must be between 0 and 8760 hours.');
  }
  if (!Number.isInteger(draft.calendar.durationMinutes) || draft.calendar.durationMinutes < 1 || draft.calendar.durationMinutes > 1439) {
    throw new Error('Day-trip duration must be between 1 and 1439 minutes.');
  }
  if (draft.calendar.calendarId && !calendarIds.has(draft.calendar.calendarId)) {
    throw new Error('Calendar export must reference a configured calendar.');
  }
  if (draft.calendar.hint.enabled && !draft.calendar.calendarId) {
    throw new Error('Calendar hint requires a configured calendar export.');
  }
  if (!draft.calendar.hint.template.trim()) {
    throw new Error('Calendar hint template is required.');
  }
  if (!/^([01]\d|2[0-3]):[0-5]\d$/.test(draft.weather.sendAtLocalTime)) {
    throw new Error('Weather forecast send time must use HH:mm in 24-hour time.');
  }
  if (!draft.weather.template.trim()) {
    throw new Error('Weather forecast template is required.');
  }
  const allowedTokens = new Set([...questionKeys, ...EVENTS_PROFILE_TEMPLATE_TOKENS.map((item) => item.token), ...EVENTS_DATE_TEMPLATE_TOKENS.map((item) => item.token), ...EVENT_SPAN_TEMPLATE_TOKENS]);
  const groupHintTokens = new Set([...allowedTokens, ...EVENTS_GROUP_HINT_TEMPLATE_TOKENS.map((item) => item.token), 'calendarPageUrl']);
  const editAnnouncementTokens = new Set([...allowedTokens, ...EVENTS_EDIT_ANNOUNCEMENT_TEMPLATE_TOKENS.map((item) => item.token), 'calendarPageUrl']);
  const calendarHintTokens = new Set([...allowedTokens, ...EVENTS_CALENDAR_HINT_TEMPLATE_TOKENS.map((item) => item.token), 'calendarPageUrl']);
  const weatherTokens = new Set([...allowedTokens, ...EVENTS_WEATHER_TEMPLATE_TOKENS.map((item) => item.token)]);
  for (const option of draft.poll.options) {
    validateEventsConditionalTextOrThrow('Poll option label', option.label, allowedTokens);
  }
  for (const [label, template] of [
    ['Poll title template', draft.poll.titleTemplate],
    ['Group title template', draft.group.titleTemplate],
    ['Calendar title template', draft.calendar.titleTemplate],
    ['Calendar description template', draft.calendar.descriptionTemplate]
  ] as const) {
    validateEventsTemplateOrThrow(label, template, allowedTokens);
  }
  validateEventsTemplateOrThrow('Event group hint template', draft.eventGroupHint.template, groupHintTokens, true);
  validateEventsTemplateOrThrow('Event edit announcement template', draft.eventEditAnnouncement.template, editAnnouncementTokens, true);
  validateEventsTemplateOrThrow('Calendar hint template', draft.calendar.hint.template, calendarHintTokens, true);
  validateEventsTemplateOrThrow('Weather forecast template', draft.weather.template, weatherTokens, true);
}

function validateEventsTemplateOrThrow(label: string, template: string, allowedTokens: Set<string>): void {
  const issue = validateEventTemplateText(template, allowedTokens)[0];
  if (issue) {
    throw new Error(`${label}: ${issue.message}.`);
  }
}

function validateEventsConditionalTextOrThrow(label: string, template: string, allowedTokens: Set<string>): void {
  const issue = validateEventConditionalText(template, allowedTokens)[0];
  if (issue) {
    throw new Error(`${label}: ${issue.message}.`);
  }
}

function validateEventCalendarDraft(calendar: EventCalendarDraft): void {
  if (!/^[a-z][a-z0-9-]*$/.test(calendar.id.trim())) {
    throw new Error('Calendar ID must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.');
  }
  if (!calendar.label.trim()) {
    throw new Error('Calendar label is required.');
  }
  if (!calendar.directory.trim()) {
    throw new Error('Calendar directory is required.');
  }
  if (calendar.directory.startsWith('/') || calendar.directory.split(/[\\/]+/).some((part) => part === '.' || part === '..')) {
    throw new Error('Calendar directory must be a relative path without dot segments.');
  }
  if (calendar.publication.feedId.trim() && !/^[a-z][a-z0-9-]*$/.test(calendar.publication.feedId.trim())) {
    throw new Error('Published feed ID must start with a lowercase letter and contain only lowercase letters, numbers, and hyphens.');
  }
  if (calendar.publication.secretFieldName.trim() && !/^[A-Za-z_][A-Za-z0-9_.-]*$/.test(calendar.publication.secretFieldName.trim())) {
    throw new Error('Secret field must start with a letter or underscore and contain only letters, numbers, dots, underscores, or hyphens.');
  }
  for (const [label, value] of [
    ['Publication POST URL', calendar.publication.endpointUrl],
    ['Hosted calendar URL', calendar.publication.calendarUrl]
  ] as const) {
    if (value.trim()) {
      try {
        new URL(value.trim());
      } catch {
        throw new Error(`${label} must be a valid URL.`);
      }
    }
  }
}

async function copyToClipboard(value: string, success: (content: string) => void, error: (content: string) => void): Promise<void> {
  try {
    await navigator.clipboard.writeText(value);
    success('Copied.');
  } catch (copyError) {
    error(errorMessage(copyError));
  }
}
