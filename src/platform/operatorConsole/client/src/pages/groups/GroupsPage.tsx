import { confirmExitGroup, exitGroupLabel, exitGroupSuccess, postExitGroup } from '../whatsapp/conversationActions';
import {
  useFormController, Field, useFeedback, Alert, Avatar, Badge, Button, Accordion, DrawerPanel, Empty, Form, Input, ConfirmAction,
  Segmented, ComboBox, Space, Switch, QRCode, Tooltip, BodyText, Heading, TextArea, SearchField,
} from "#ui";

import { ChatPanelsContext, MemberPanels } from '../whatsapp/ChatPanels';
import { failedOperationSteps, nativeControlOperationProgress, OperationResultSummary } from './NativeOperationResult';
import { NativeOperationStatus } from './NativeOperationStatus';
import { useLocation } from 'react-router-dom';
import { GroupMembershipActivity } from './GroupMembershipActivity';
import { GroupPhotoInput, NativeTargetPicker } from './nativeControlInputs';
import { WhatsAppInfoPane, type WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';
import { CollectionPreview } from '../../components/CollectionPreview';
import type { ReactElement, ReactNode } from 'react';
import { useContext, useCallback, useEffect, useMemo, useRef, useState } from 'react';

import { DangerRow, EntityRow } from '../../components/modern';
import { Bell, GitBranch, Link2, MessageSquare, Play, Shield, ShieldAlert, Users } from "../../components/ActionSymbols";
import { Pencil, Plus, Settings, Trash2 } from "#ui/icons";
import { api, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import type { JsonRecord } from '../../components/value';
import { SchemaValueInput, StringListInput } from '../../components/SchemaForm';
import type { ControlSchemaMetadata, ControlUiHint } from '../../types';
import { LatestRequestController } from './latestRequest';
import { memberDisplayName, memberOptionPathsForNativeControl, memberOptionsForNativeControl, type WidSelectOption } from './memberOptions';

export type GroupKind = 'community' | 'announcement' | 'general' | 'child' | 'standalone' | 'orphan';

interface GroupBindingOption {
  runtimeBindingId: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  envFile?: string | undefined;
  label: string;
}

export interface GroupSummary {
  id: string;
  chatId: string;
  displayName: string;
  enrollmentStatus: string;
  whatsAppDeparture?: 'LEFT' | 'REMOVED' | 'UNKNOWN' | undefined;
  membershipObservedAt?: string | undefined;
  scopes?: Array<{
    id: string;
    name: string;
    kind: string;
    memberCollection?: boolean | undefined;
    directlyAttached: boolean;
    inheritedFromCommunityChatId?: string | undefined;
    inheritedFromCommunityName?: string | undefined;
  }> | undefined;
  coveragePolicy?: {
    enabled: boolean;
    createdAt?: string | undefined;
    updatedAt?: string | undefined;
  } | undefined;
  communityMetadata?: {
    linkedParentChatId?: string | undefined;
    isCommunity?: boolean | undefined;
    isCommunityAnnounce?: boolean | undefined;
    metadataSource?: string | undefined;
    observedAt?: string | undefined;
  } | undefined;
  latestCapability?: {
    botIsMember: boolean;
    botIsAdmin: boolean;
    botIsSuperAdmin: boolean;
    checkedAt: string;
  } | undefined;
}

interface CommunityNode {
  community: GroupSummary;
  announcementGroups: GroupSummary[];
  childGroups: GroupSummary[];
}

export interface GroupTreeState {
  historicalRelationships?: Array<{ pluginId: string; label: string; chatId: string; formerParentId: string }>;
  lifecycle?: Array<{ chatId: string; formerParentChatId: string | null; formerUnitId: string | null; dismantledAt: string }>;
  ok: boolean;
  groups: GroupSummary[];
  communities: CommunityNode[];
  standaloneGroups: GroupSummary[];
  orphanChildGroups: GroupSummary[];
  bindings: GroupBindingOption[];
  selectedBinding: GroupBindingOption | null;
}

interface ScopeOption {
  value: string;
  label: string;
  kind: string;
}

interface LiveDetail {
  status?: GroupSummary | null | undefined;
  metadata?: JsonRecord | undefined;
  linkedGroups?: Array<{ chatId: string; displayName: string; isCommunityAnnounce?: boolean; isGeneralSubgroup?: boolean }> | undefined;
  participants?: Array<{
    wid: string;
    identityId: string;
    isBot: boolean;
    displayName?: string;
    memberTag?: string;
    isAdmin: boolean;
    isSuperAdmin: boolean;
  }> | undefined;
  capabilities?: JsonRecord | undefined;
  contacts?: Array<{ wid: string; identityId: string; displayName?: string }> | undefined;
  botIdentityId?: string | undefined;
  nativeControls?: NativeControlsState | undefined;
  liveWarnings?: string[] | undefined;
  liveError?: string | undefined;
  failedReads?: number;
}

interface NativeControlsState {
  targetKind: string;
  role: JsonRecord;
  controls: NativeControlState[];
}

interface NativeControlState {
  descriptor: NativeControlDescriptor;
  availability: NativeControlAvailability;
  currentValue?: unknown;
}

interface NativeControlDescriptor {
  id: string;
  area: string;
  label: string;
  description: string;
  section: string;
  order: number;
  targetKinds: string[];
  requiredRole: string;
  requiredCapabilities: string[];
  mutationKind: string;
  schema: ControlSchemaMetadata;
  ui: ControlUiHint;
  implementation: string;
  bulkSupported: boolean;
  dangerous: boolean;
  runtimeActionId?: string | undefined;
  memberOptionRules?: Array<{
    path: string;
    eligibility: 'known-non-participants' | 'participants' | 'non-admin-participants' | 'admin-participants';
    when?: { path: string; equals: string } | undefined;
  }> | undefined;
  unsupportedReason?: string | undefined;
  currentValuePaths?: string[] | undefined;
}

interface NativeControlAvailability {
  visible: boolean;
  enabled: boolean;
  reason?: string | undefined;
  targetKind: string;
  requiredRole: string;
  implementation: string;
}

function NativeControlsPanel(props: {
  chatId: string;
  runtimeBindingId?: string | undefined;
  live?: LiveDetail | null | undefined;
  nativeControls?: NativeControlsState | undefined;
  catalogControls?: NativeControlDescriptor[] | undefined;
  sections?: string[] | undefined;
  ids?: string[] | undefined;
  excludeIds?: string[] | undefined;
  onRetry?: (() => void) | undefined;
  onOperationStarted?: ((result: unknown) => void) | undefined;
  defaults?: Record<string, unknown> | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const included = new Set(props.sections ?? []);
  const controls = nativeControlStatesWithCatalogDescriptors(props.nativeControls?.controls ?? [], props.catalogControls)
    .filter(({ descriptor, availability }) =>
      availability.visible && !['planned', 'unsupported'].includes(descriptor.implementation) &&
      (!included.size || included.has(descriptor.section)) &&
      (!props.ids || props.ids.includes(descriptor.id)) && !props.excludeIds?.includes(descriptor.id)
    )
    .filter(({ descriptor }) => {
      const roleChange = descriptor.memberOptionRules?.some(rule =>
        !rule.when && (rule.eligibility === 'non-admin-participants' || rule.eligibility === 'admin-participants'));
      return !roleChange || props.live?.participants === undefined ||
        memberOptionPathsForNativeControl(descriptor).some(path => memberOptionsForNativeControl(descriptor, props.live, undefined, path).length > 0);
    })
    .sort((left, right) => left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order);
  if (!props.nativeControls) {
    return (
      <Alert
        tone="info"
        withIcon
        title={props.live?.liveError ? 'Settings are unavailable until the account can verify them.' : 'Loading WhatsApp settings…'}
      />
    );
  }
  if (!controls.length) return <></>;
  return <Accordion className="whatsapp-info-editors" sections={controls.map(control => {
    const value = nativeValueLabel(control);
    return {
      key: control.descriptor.id,
      label: <span className="native-control-heading">
        <span>{control.descriptor.label}</span>
        {value && <bdi className="native-control-value">{value}</bdi>}
      </span>,
      children: <NativeControlField chatId={props.chatId} runtimeBindingId={props.runtimeBindingId}
        control={control} defaultValue={props.defaults?.[control.descriptor.id]} live={props.live}
        dialogs={props.dialogs} run={props.run} onRetry={props.onRetry} onOperationStarted={props.onOperationStarted} />
    };
  })} />;
}

function nativeValueLabel({ currentValue, descriptor }: NativeControlState) {
  if (!descriptor.currentValuePaths?.length && descriptor.id !== 'community.groupVisibility') return undefined;
  if (typeof currentValue === 'boolean') return currentValue ? 'On' : 'Off';
  if (typeof currentValue === 'string' || typeof currentValue === 'number') {
    const option = descriptor.schema.enum?.find(option => option.value === String(currentValue))?.label;
    return option ?? String(currentValue);
  }
  return 'Unknown';
}

function nativeControlStatesWithCatalogDescriptors(states: NativeControlState[], catalogControls: NativeControlDescriptor[] | undefined): NativeControlState[] {
  if (!catalogControls?.length) {
    return states;
  }
  const catalogById = new Map(catalogControls.map((descriptor) => [descriptor.id, descriptor]));
  return states.map((state) => {
    const catalogDescriptor = catalogById.get(state.descriptor.id);
    return catalogDescriptor ? { ...state, descriptor: { ...state.descriptor, ...catalogDescriptor } } : state;
  });
}

function NativeControlField(props: {
  chatId: string;
  runtimeBindingId?: string | undefined;
  control: NativeControlState;
  defaultValue?: unknown;
  onRetry?: (() => void) | undefined;
  onOperationStarted?: ((result: unknown) => void) | undefined;
  live?: LiveDetail | LiveDetail[] | null | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const { descriptor, availability } = props.control;
  const [draft, setDraft] = useState<unknown>(() => nativeControlDraft(props.control, props.defaultValue));
  const [lastResult, setLastResult] = useState<unknown>(undefined);
  const [submitting, setSubmitting] = useState(false);
  const draftResetKey = nativeControlDraftResetKey(props.control, props.defaultValue);
  useEffect(() => {
    setDraft(nativeControlDraft(props.control, props.defaultValue));
  }, [draftResetKey]);
  const roleEvidence = Array.isArray(props.live) ? undefined : props.live?.nativeControls?.role.evidence;
  const parentRoleUnavailable = (descriptor.requiredRole === 'community_admin' || descriptor.requiredRole === 'community_owner') &&
    Array.isArray(roleEvidence) && roleEvidence.includes('parent-community-role-unavailable');
  const disabled = !availability.enabled;
  const actionLike = descriptor.ui.widget === 'action';
  const displayOnly = descriptor.id === 'community.groupVisibility';
  const selectMessage = descriptor.runtimeActionId === 'native.message.delete' || descriptor.id === 'group.adminReports.submit';
  const selectGroup = descriptor.id === 'community.groups.attachExisting';
  const inviteResult = recordValue(recordValue(lastResult)?.result);
  const inviteUrl = typeof inviteResult?.inviteUrl === 'string' &&
    /^https:\/\/chat\.whatsapp\.com\/[A-Za-z0-9_-]+$/.test(inviteResult.inviteUrl) ? inviteResult.inviteUrl : undefined;
  const explicitApplyOnly = descriptor.dangerous && nativeControlUsesStringListInput(descriptor);

  const commit = async (value: unknown = draft) => {
    if (disabled || submitting || (value === undefined && descriptor.currentValuePaths?.length)) {
      return;
    }
    const work = () => api('/api/v1/whatsapp/native-controls/mutate', {
      method: 'POST',
      bodyJson: {
        runtimeBindingId: props.runtimeBindingId,
        chatId: props.chatId,
        controlId: descriptor.id,
        value,
        confirm: descriptor.dangerous
      }
    });
    const runAndRemember = async () => {
      setSubmitting(true);
      try {
        const result = await props.run(work, `${descriptor.label} applied.`);
        if (nativeControlOperationProgress(result)) props.onOperationStarted?.(result);
        else setLastResult(result);
      } finally {
        setSubmitting(false);
      }
    };
    if (descriptor.dangerous) {
      props.dialogs.confirm({
        title: `${descriptor.label}?`,
        content: descriptor.description,
        confirm: { label: actionLike ? descriptor.label : 'Confirm', destructive: true, onPress: runAndRemember },
      });
      return;
    }
    await runAndRemember();
  };

  return (
    <div className="whatsapp-info-editor">
      <Space direction="vertical" size="small" className="full-width">
        <BodyText type="secondary">{descriptor.description}</BodyText>
        {displayOnly ? <BodyText>{draft === 'hidden' ? 'Hidden' : draft === 'visible' ? 'Visible' : 'Unknown'}</BodyText> : null}
        {!availability.enabled && !displayOnly ? <Space wrap>
          <BodyText type="secondary">{availability.reason ?? 'Unavailable for this target.'}</BodyText>
          {props.onRetry && parentRoleUnavailable
            ? <Button size="small" onClick={props.onRetry}>Retry</Button> : null}
        </Space> : null}
        {descriptor.mutationKind === 'image' ? <GroupPhotoInput disabled={disabled} onChange={setDraft} /> : null}
        {selectMessage || selectGroup ? <NativeTargetPicker
          kind={selectMessage ? 'message' : 'group'}
          runtimeBindingId={props.runtimeBindingId}
          chatId={props.chatId}
          disabled={disabled}
          onChange={value => setDraft((current: unknown) => ({ ...recordValue(current), ...(selectMessage ? { messageId: value } : { childChatId: value }) }))}
        /> : null}
        {selectGroup ? <ComboBox aria-label="Visibility of attached group" value={recordValue(draft)?.visibility ?? 'visible'}
          options={[{ value: 'visible', label: 'Visible to community members' }, { value: 'hidden', label: 'Group members only' }]}
          disabled={disabled} onChange={visibility => setDraft((current: unknown) => ({ ...recordValue(current), visibility }))} /> : null}
        {!actionLike && !displayOnly && descriptor.mutationKind !== 'image' && !selectMessage && !selectGroup ? (
          <NativeControlInput
            descriptor={descriptor}
            draft={draft}
            disabled={disabled}
            stringOptionsByPath={nativeControlStringOptions(descriptor, props.live, draft)}
            autoCommitStringLists={!explicitApplyOnly}
            onChange={setDraft}
            onCommit={(value) => {
              if (descriptor.mutationKind === 'image' || explicitApplyOnly) {
                setDraft(value);
                return;
              }
              void commit(value);
            }}
          />
        ) : null}
        {!displayOnly ? <Button
          disabled={disabled || submitting ||
            (descriptor.currentValuePaths?.length ? draft === undefined : false) ||
            (selectMessage && !recordValue(draft)?.messageId) || (selectGroup && !recordValue(draft)?.childChatId) ||
            (descriptor.mutationKind === 'image' && !(recordValue(draft)?.photo || recordValue(draft)?.remove))}
          busy={submitting}
          destructive={descriptor.dangerous}
          icon={descriptor.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void commit()}
        >
          {actionLike || selectGroup ? descriptor.label : 'Save'}
        </Button> : null}
        {inviteUrl ? <Space direction="vertical">
          <BodyText copyable>{inviteUrl}</BodyText>
          <QRCode value={inviteUrl} size={160} bgColor="#ffffff" color="#182928" />
          <Space wrap>
            <Button href={inviteUrl} target="_blank" rel="noopener noreferrer">Open invite</Button>
            {typeof navigator.share === 'function' ? <Button onClick={() => void navigator.share({ url: inviteUrl }).catch(() => undefined)}>Share link</Button> : null}
          </Space>
        </Space> : null}
        {lastResult !== undefined && !inviteUrl ? (
          <>
            <OperationResultSummary result={lastResult} />
            <ResourceView value={lastResult as JsonRecord} />
          </>
        ) : null}
      </Space>
    </div>
  );
}

function recordValue(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
}

function NativeControlInput(props: {
  descriptor: NativeControlDescriptor;
  draft: unknown;
  disabled: boolean;
  stringOptionsByPath?: Record<string, WidSelectOption[]> | undefined;
  autoCommitStringLists?: boolean | undefined;
  onChange: (value: unknown) => void;
  onCommit: (value: unknown) => void;
}): ReactElement {
  if (props.draft === undefined && (props.descriptor.schema.type === 'boolean' || props.descriptor.schema.type === 'enum')) {
    const boolean = props.descriptor.schema.type === 'boolean';
    return <ComboBox aria-label={props.descriptor.label} placeholder="Unknown" disabled={props.disabled}
      options={boolean ? [{ value: 'on', label: 'On' }, { value: 'off', label: 'Off' }] : (props.descriptor.schema.enum ?? [])}
      onChange={choice => {
        const value = boolean ? choice === 'on' : choice;
        props.onChange(value);
        props.onCommit(value);
      }} />;
  }
  return (
    <SchemaValueInput
      schema={props.descriptor.schema}
      ui={props.descriptor.ui.widget === 'action' ? { widget: 'text' } : props.descriptor.ui}
      value={props.draft}
      disabled={props.disabled}
      stringOptionsByPath={props.stringOptionsByPath}
      autoCommitStringLists={props.autoCommitStringLists}
      onChange={props.onChange}
      onCommit={props.onCommit}
    />
  );
}

function nativeControlUsesStringListInput(descriptor: NativeControlDescriptor): boolean {
  return (
    (descriptor.schema.type === 'secret' && descriptor.schema.format === 'json') ||
    descriptor.ui.widget === 'tags' ||
    (descriptor.schema.type === 'array' && (!descriptor.schema.items || descriptor.schema.items.type === 'string'))
  );
}

function nativeControlDraft(control: NativeControlState, defaultValue: unknown): unknown {
  return control.currentValue ?? defaultValue ??
    (control.descriptor.currentValuePaths?.length ? undefined : defaultForNativeSchema(control.descriptor.schema));
}

function nativeControlDraftResetKey(control: NativeControlState, defaultValue: unknown): string {
  return [
    control.descriptor.id,
    stableUnknownKey(control.currentValue),
    stableUnknownKey(defaultValue)
  ].join('\n');
}

function stableUnknownKey(value: unknown): string {
  if (value === undefined) {
    return 'undefined';
  }
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

function defaultForNativeSchema(schema: ControlSchemaMetadata): unknown {
  if (schema.type === 'array') return [];
  if (schema.type === 'boolean') return false;
  if (schema.type === 'number') return 0;
  if (schema.type === 'object') {
    return Object.fromEntries(Object.entries(schema.properties ?? {}).map(([key, child]) => [key, defaultForNativeSchema(child)]));
  }
  if (schema.type === 'enum') return schema.enum?.[0]?.value ?? '';
  return '';
}

function nativeControlStringOptions(control: NativeControlDescriptor, live: LiveDetail | LiveDetail[] | null | undefined, draft: unknown): Record<string, WidSelectOption[]> | undefined {
  if (control.mutationKind !== 'members') {
    return undefined;
  }
  const optionsByPath: Record<string, WidSelectOption[]> = {};
  for (const path of memberOptionPathsForNativeControl(control)) {
    const options = widOptionsForNativeControl(control, live, draft, path);
    if (options.length) {
      optionsByPath[path] = options;
    }
  }
  return Object.keys(optionsByPath).length ? optionsByPath : undefined;
}

function widOptionsForNativeControl(control: NativeControlDescriptor, live: LiveDetail | LiveDetail[] | null | undefined, draft: unknown, path: string): WidSelectOption[] {
  return memberOptionsForNativeControl(control, live, draft, path);
}

export function GroupDetailWorkspace(props: {
  avatarUrl?: string | undefined;
  parentName?: string | undefined;
  openGroupInfo?: ((id: string, name?: string) => void) | undefined;
  createChild?: (() => void) | undefined;
  groupDirectory?: ((linked: LiveDetail['linkedGroups']) => ReactNode) | undefined;
  chatSettings?: ReactNode;
  /** USER 12-11: waap's and plugins' pages in the chat's Settings, after WhatsApp's own. */
  extraPages?: WhatsAppInfoPage[] | undefined;
  selected: { group: GroupSummary; kind: GroupKind } | null;
  runtimeBindingId?: string | undefined;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
  onChanged: () => void;
}): ReactElement {
  const { toast } = useFeedback();
  const [live, setLive] = useState<LiveDetail | null>(null);
  const [loading, setLoading] = useState(false);
  const group = props.selected?.group;
  const selectedTargetKey = group ? `${props.runtimeBindingId ?? ''}\n${group.chatId}` : '';
  const groupRef = useRef(group);
  const targetKeyRef = useRef(selectedTargetKey);
  const liveRequests = useRef(new LatestRequestController());
  groupRef.current = group;
  targetKeyRef.current = selectedTargetKey;

  const loadLive = useCallback(async () => {
    const chatId = groupRef.current?.chatId;
    if (!chatId) return;
    const requestTargetKey = `${props.runtimeBindingId ?? ''}\n${chatId}`;
    const request = liveRequests.current.begin();
    const isCurrent = () => request.isCurrent() && targetKeyRef.current === requestTargetKey;
    setLoading(true);
    try {
      const params = new URLSearchParams();
      if (props.runtimeBindingId) params.set('runtimeBindingId', props.runtimeBindingId);
      const query = params.toString();
      const detail = await api<LiveDetail>(
        `/api/v1/groups/${encodeURIComponent(chatId)}/live${query ? `?${query}` : ''}`,
        { signal: request.signal }
      );
      if (isCurrent()) {
        setLive(previous => detail.liveError ? unavailableGroupDetail(previous, detail) : detail);
      }
    } catch (error) {
      if (isCurrent()) {
        setLive(previous => unavailableGroupDetail(previous, { status: groupRef.current ?? null, liveError: errorMessage(error) }));
      }
    } finally {
      if (isCurrent()) {
        request.finish();
        setLoading(false);
      }
    }
  }, [props.runtimeBindingId]);

  useEffect(() => {
    setLive(null);
    if (group) {
      void loadLive();
    } else {
      liveRequests.current.cancel();
      setLoading(false);
    }
    return () => liveRequests.current.cancel();
  }, [group?.chatId, loadLive]);

  const run = async (work: () => Promise<unknown>, success: string): Promise<unknown | undefined> => {
    try {
      const result = await work();
      const operation = nativeControlOperationProgress(result);
      const failedSteps = failedOperationSteps(result);
      if (operation?.status === 'queued' || operation?.status === 'running') {
        toast.info(`${success} The operation is running in the background.`);
      } else if (operation?.status === 'failed') {
        toast.error(operation.error ?? `${success} The operation failed.`);
      } else if (recordValue(result)?.status === 'partial') {
        toast.warning('WhatsApp only confirmed part of this operation.');
      } else if (failedSteps.length > 0) {
        toast.warning(`${success} ${failedSteps.length} step(s) need attention.`);
      } else {
        toast.success(success);
      }
      if (operation?.status !== 'queued' && operation?.status !== 'running') {
        props.onChanged();
        await loadLive();
      }
      return result;
    } catch (error) {
      toast.error(errorMessage(error));
      return undefined;
    }
  };

  if (!group || !props.selected) return <></>;
  const targetKind = live?.nativeControls?.targetKind;
  // A generic child classification must not expose Exit group on Announcements.
  const kind = props.selected.kind === 'announcement' || group.communityMetadata?.isCommunityAnnounce ? 'announcement'
    : targetKind === 'community' || targetKind === 'announcement' ? targetKind
    : targetKind === 'general_chat' ? 'general'
    : targetKind === 'community_child' ? 'child' : props.selected.kind;
  return <EmbeddedGroupSettings avatarUrl={props.avatarUrl} group={group} kind={kind} live={live}
    loading={loading} loadLive={loadLive} run={run} runtimeBindingId={props.runtimeBindingId}
    nativeCatalogControls={props.nativeCatalogControls} dialogs={props.dialogs} parentName={props.parentName}
    openGroupInfo={props.openGroupInfo} createChild={props.createChild} groupDirectory={props.groupDirectory}
    chatSettings={props.chatSettings} extraPages={props.extraPages} />;
}

function unavailableGroupDetail(previous: LiveDetail | null, failure: LiveDetail): LiveDetail {
  return {
    ...failure,
    failedReads: (previous?.failedReads ?? 0) + 1,
    metadata: previous?.metadata ?? failure.metadata,
    participants: previous?.participants,
    contacts: previous?.contacts,
    linkedGroups: previous?.linkedGroups,
    nativeControls: undefined,
    capabilities: undefined
  };
}

function groupReadFailure(error: string): string {
  if (/too many (clients|database connections)|connection pool/i.test(error)) return 'WAAP is busy. Try again in a moment.';
  if (/not ready|not linked|session closed|runtime bridge|account is stopped/i.test(error))
    return 'Check that the selected account is running and connected to WhatsApp.';
  if (/timed? out|timeout/i.test(error)) return 'The account took too long to return the settings.';
  if (/stable identity|bot identity/i.test(error)) return 'WAAP could not verify the account or group members.';
  if (/participants:/i.test(error)) return 'The account could not read the member list.';
  if (/metadata:/i.test(error)) return 'The account could not read the group details.';
  return 'Check the selected account or open Technical details for more information.';
}

const IDENTITY_SECTIONS = ['Group Identity', 'Community Identity'];
const MEMBER_SECTIONS = ['Group Members', 'Group Admins', 'Community Members', 'Community Admins'];
const PERMISSION_SECTIONS = ['Permissions', 'Group Permissions', 'Community Admission', 'General Chat', 'Join Control', 'Moderation'];
const INVITE_CONTROLS = ['community.inviteLink.view', 'community.inviteLink.reset', 'group.inviteLink.view', 'group.inviteLink.reset'];
const LIFECYCLE_CONTROLS = ['community.groups.unlink', 'community.deactivate', 'community.dismantle', 'group.dismantle'];

function EmbeddedGroupSettings(props: {
  group: GroupSummary;
  kind: GroupKind;
  live: LiveDetail | null;
  loading: boolean;
  loadLive: () => Promise<void>;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
  avatarUrl?: string | undefined;
  parentName?: string | undefined;
  openGroupInfo?: ((id: string, name?: string) => void) | undefined;
  createChild?: (() => void) | undefined;
  groupDirectory?: ((linked: LiveDetail['linkedGroups']) => ReactNode) | undefined;
  chatSettings?: ReactNode;
  extraPages?: WhatsAppInfoPage[] | undefined;
  runtimeBindingId?: string | undefined;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
}): ReactElement {
  const { group, live } = props;
  const [submittedOperation, setSubmittedOperation] = useState<unknown>();
  const isCommunity = props.kind === 'community';
  const parent = typeof live?.metadata?.linkedParent === 'string'
    ? live.metadata.linkedParent : group.communityMetadata?.linkedParentChatId;
  const participants = live?.participants;
  const [memberQuery, setMemberQuery] = useState('');
  const admins = participants?.filter(person => person.isAdmin || person.isSuperAdmin).length;
  const count = participants ? `${participants.length} ${participants.length === 1 ? 'member' : 'members'}` : undefined;
  const groupType = props.kind === 'child' && live?.metadata?.isHidden === true ? 'Hidden group' : kindLabel(props.kind);
  const title = typeof live?.metadata?.displayName === 'string' ? live.metadata.displayName : group.displayName;
  const description = recordValue(live?.metadata?.raw)?.description;
  const retry = () => {
    if (!props.loading) void props.loadLive();
  };
  const failedReads = live?.failedReads ?? 0;
  const controlProps = {
    chatId: group.chatId, runtimeBindingId: props.runtimeBindingId, live,
    nativeControls: live?.nativeControls, catalogControls: props.nativeCatalogControls,
    dialogs: props.dialogs, run: props.run, flat: true, onRetry: retry
  };
  const effective = live?.nativeControls?.controls ?? [];
  const [operationStatus, setOperationStatus] = useState<string>();
  const operationPending = operationStatus === 'queued' || operationStatus === 'running';
  const canCreate = effective.some(control => control.descriptor.id === 'community.childGroups.create' && control.availability.enabled);
  const parentRoleMissing = Array.isArray(live?.nativeControls?.role.evidence) &&
    live.nativeControls.role.evidence.includes('parent-community-role-unavailable');
  const pages: WhatsAppInfoPage[] = [
    { id: 'profile', title: isCommunity ? 'Community profile' : 'Group profile', icon: Pencil,
      content: <NativeControlsPanel {...controlProps} sections={IDENTITY_SECTIONS} /> },
    { id: 'members', title: 'Members', icon: Users,
      detail: count ? `${count}${admins ? ` · ${admins} ${admins === 1 ? 'admin' : 'admins'}` : ''}` : undefined,
      toolbar: participants?.length ? <SearchField allowClear aria-label="Search members" placeholder="Search members"
        value={memberQuery} onChange={event => {
          setMemberQuery(event.target.value);
          event.currentTarget.closest('.conversation-settings')?.scrollTo({ top: 0 });
        }} /> : null,
      content: <MembersTab {...props} query={memberQuery} /> },
    ...(isCommunity ? [{ id: 'groups', title: 'Groups', icon: GitBranch,
      detail: live?.linkedGroups?.length,
      content: <Space direction="vertical" className="full-width">
        {props.groupDirectory?.(live?.linkedGroups)}
        {props.createChild && canCreate ? <Button variant="primary" icon={<Plus size={16} />} onClick={props.createChild}>Create group</Button> : null}
        <Accordion flat sections={[{ key: 'add', label: 'Attach an existing group', children: <>
          <NativeControlsPanel {...controlProps} ids={['community.groups.attachExisting']} />
        </> }]} />
      </Space> }] : []),
    { id: 'permissions', title: 'Permissions', icon: Shield,
      detail: parentRoleMissing ? 'Community permissions unavailable' : undefined,
      content: <Space direction="vertical" className="full-width">
        {parentRoleMissing ? <Space wrap><BodyText type="secondary">Could not read your role in the community.</BodyText>
          <Button size="small" busy={props.loading} onClick={retry}>Retry</Button></Space> : null}
        <NativeControlsPanel {...controlProps} sections={PERMISSION_SECTIONS} />
      </Space> },
    { id: 'invite', title: 'Invite link', icon: Link2,
      content: <NativeControlsPanel {...controlProps} ids={INVITE_CONTROLS} /> },
    ...(!isCommunity ? [{ id: 'chat-settings', title: 'Notifications, privacy and media', icon: Bell,
      content: <Space direction="vertical" className="full-width">
        {props.chatSettings}
        <NativeControlsPanel {...controlProps} sections={['Retention & Privacy']} />
      </Space> }] : []),
    ...(props.kind === 'announcement' ? [{ id: 'announcements', title: 'Announcements', icon: MessageSquare,
      content: <NativeControlsPanel {...controlProps} sections={['Announcements']} /> }] : []),
    ...(props.extraPages ?? [])
  ];
  return <WhatsAppInfoPane title={title} avatarUrl={props.avatarUrl}
    subtitle={<>{groupType}{parent ? <> in <button type="button" className="whatsapp-info-parent"
      onClick={() => props.openGroupInfo?.(parent, props.parentName)}>{props.parentName ?? 'Community'}</button></> : null}
      {count ? ` · ${count}` : ''}</>}
    description={typeof description === 'string' ? description : undefined}
    loading={props.loading} refresh={retry} pages={pages}
    feedback={live?.liveError ? <Alert tone={props.loading ? 'info' : 'error'} withIcon role="status"
      title={props.loading ? 'Checking WhatsApp settings…'
        : failedReads > 1 ? `Retry ${failedReads - 1} failed` : 'Could not load WhatsApp settings'}
      detail={<>{!props.loading && groupReadFailure(live.liveError)}
        {participants && ' Showing the last verified details.'}</>}
      action={<Button busy={props.loading} onClick={retry}>{props.loading ? 'Retrying…' : 'Retry'}</Button>} /> : null}
    technical={<Space direction="vertical" className="full-width">
      <BodyText copyable>{group.chatId}</BodyText>
      {live?.liveError ? <BodyText>{live.liveError}</BodyText> : null}
      {live?.liveWarnings?.map(warning => <BodyText key={warning}>{warning}</BodyText>)}
      <ResourceView value={live?.metadata ?? {}} />
    </Space>}
    footer={<Space direction="vertical" className="full-width">
      {props.runtimeBindingId ? <NativeOperationStatus runtimeBindingId={props.runtimeBindingId} chatId={group.chatId}
        controlId={isCommunity ? 'community.dismantle' : 'group.dismantle'} initial={submittedOperation} onStatus={setOperationStatus} /> : null}
      <DangerTab {...props} operationPending={operationPending}
        onOperationStarted={result => {
          setOperationStatus(nativeControlOperationProgress(result)?.status);
          setSubmittedOperation(result);
        }} />
    </Space>} />;
}

function MembersTab(props: {
  query: string;
  group: GroupSummary;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  loading: boolean;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const host = useContext(ChatPanelsContext);
  const [picked, setPicked] = useState('');
  const requestsLinked = new URLSearchParams(useLocation().search).get('linkedPlacement') === 'requests';
  const participants = props.live?.participants ?? [];
  const needle = props.query.trim().toLocaleLowerCase();
  const memberTools = host?.panels.some(panel => panel.placement === 'member');
  const matches = participants.map(participant => ({
    participant,
    name: memberDisplayName(participant, props.live?.contacts)
  })).filter(({ name, participant }) =>
    [name, participant.wid, participant.identityId].some(value => value.toLocaleLowerCase().includes(needle))
  ).sort((left, right) => left.name.localeCompare(right.name));
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {matches.length ? (
        <CollectionPreview key={needle} rows={matches} label="members">
          {rows => <div className="m-list member-list">{rows.map(({ participant, name: displayName }) => {
            const phone = /@(s\.whatsapp\.net|c\.us)$/.test(participant.wid) ? `+${participant.wid.split('@')[0]?.split(':')[0]}` : '';
            const named = displayName !== participant.wid;
            const title = named ? displayName : phone || 'Unknown member';
            const role = participant.isSuperAdmin ? 'Owner' : participant.isAdmin ? 'Admin' : null;
            return (
              <div key={participant.identityId}>
              <EntityRow onClick={memberTools && !participant.isBot ? () => setPicked(picked === participant.identityId ? '' : participant.identityId) : undefined}
                leading={<Avatar size={34}>{named ? displayName.replace(/[^\p{L}]/gu, '').slice(0, 1).toUpperCase() : '?'}</Avatar>}
                title={title}
                subtitle={[role, participant.memberTag, named && phone ? phone : null].filter(Boolean).join(' · ') || undefined}
                ariaLabel={memberTools && !participant.isBot ? `Tools for ${title}` : undefined} />
              {picked === participant.identityId && <MemberPanels member={participant} />}
              </div>
            );
          })}</div>}
        </CollectionPreview>
      ) : <Empty compact description={props.loading ? 'Loading members…' : needle ? 'No matching members' : 'WhatsApp did not send the member list'} />}
      {props.runtimeBindingId && props.live?.capabilities?.botIsMember === true && !props.group.communityMetadata?.isCommunity ? (
        <GroupMembershipActivity requestsLinked={requestsLinked} runtimeBindingId={props.runtimeBindingId} chatId={props.group.chatId}
          canApprove={props.live.capabilities.canApproveMembers === true}
          contacts={props.live.contacts ?? []} />
      ) : requestsLinked && !props.loading ? <Alert tone="info" title="Join requests are unavailable for this group and account." /> : null}
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        sections={MEMBER_SECTIONS}
        excludeIds={INVITE_CONTROLS}
        dialogs={props.dialogs}
        run={props.run}
      />
    </Space>
  );
}

function DangerTab(props: {
  operationPending?: boolean | undefined;
  onOperationStarted?: ((result: unknown) => void) | undefined;
  group: GroupSummary;
  kind: GroupKind;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  dialogs: ReturnType<typeof useFeedback>['dialogs'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const canLeave = props.kind !== 'community' && props.kind !== 'announcement' && props.live?.capabilities?.botIsMember === true;
  const hasLifecycleAction = props.live?.nativeControls?.controls.some(control =>
    control.availability.visible && LIFECYCLE_CONTROLS.includes(control.descriptor.id)
  );
  if (!canLeave && !hasLifecycleAction) return <></>;
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {canLeave ? <DangerRow title={exitGroupLabel} description="The bot's WhatsApp account leaves the group."
        action={<Button destructive disabled={Boolean(props.operationPending)} icon={<Trash2 size={15} />}
          onClick={() => confirmExitGroup(props.dialogs, () => props.run(() => postExitGroup(props.group.chatId, props.runtimeBindingId), exitGroupSuccess))}>
          {exitGroupLabel}
        </Button>} /> : null}
      {props.live?.nativeControls ? <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.operationPending && props.live?.nativeControls ? {
          ...props.live.nativeControls,
          controls: props.live.nativeControls.controls.map(control => LIFECYCLE_CONTROLS.includes(control.descriptor.id)
            ? { ...control, availability: { ...control.availability, enabled: false, reason: 'Dismantling is in progress.' } } : control)
        } : props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        ids={LIFECYCLE_CONTROLS}
        defaults={{ 'community.groups.unlink': { parentCommunityChatId: props.group.communityMetadata?.linkedParentChatId } }}
        onOperationStarted={props.onOperationStarted}
        dialogs={props.dialogs}
        run={props.run}
      /> : null}
    </Space>
  );
}

export function CreateGroupDrawer(props: {
  open: boolean;
  scopes: Array<{ value: string; label: string }>;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { toast } = useFeedback();
  const form = useFormController();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (props.open) {
      form.reset();
    }
  }, [form, props.open]);
  return (
    <DrawerPanel title="Create Group" open={props.open} onDismiss={props.onClose} width={560} unmountOnClose>
      <Form
        controller={form}
        layout="vertical"
        onValidSubmit={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/groups', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            toast.success('Group created.');
            props.onCreated();
          } catch (error) {
            toast.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Field name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Field>
        <Field name="participantWids" label="Initial members"><StringListInput separators={[',', ' ']} placeholder="Known contact, number, or WID" /></Field>
        <Field name="profileId" label="Bot Profile (optional)"><ComboBox clearable searchable searchField="label" options={props.scopes} /></Field>
        <Field name="autoSendInviteV4" label="Send private invite when direct add is blocked" bindChecked initialValue><Switch /></Field>
        <Field name="fixture" label="Test group (fixture)" bindChecked initialValue={false}
          description="Marks it as a test group for every bot: the crew's Chats page lists it under Fixtures."><Switch /></Field>
        <Button variant="primary" type="submit" busy={saving}>Create group</Button>
      </Form>
    </DrawerPanel>
  );
}

export function CreateCommunityChildGroupDrawer(props: {
  open: boolean;
  parentCommunity?: GroupSummary | undefined;
  scopes: Array<{ value: string; label: string }>;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { toast } = useFeedback();
  const form = useFormController();
  const [saving, setSaving] = useState(false);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [parentLive, setParentLive] = useState<LiveDetail | null>(null);
  const [memberLoadError, setMemberLoadError] = useState<string | null>(null);
  const creatorOptions = useMemo(() => communityCreatorOptions(parentLive), [parentLive]);
  const attendeeOptions = useMemo(() => communityAttendeeOptions(parentLive), [parentLive]);

  useEffect(() => {
    form.reset();
    setParentLive(null);
    setMemberLoadError(null);
    if (!props.open || !props.parentCommunity || !props.runtimeBindingId) {
      return;
    }
    let active = true;
    setLoadingMembers(true);
    const params = new URLSearchParams({ runtimeBindingId: props.runtimeBindingId });
    void api<LiveDetail>(`/api/v1/groups/${encodeURIComponent(props.parentCommunity.chatId)}/live?${params.toString()}`)
      .then((live) => {
        if (active) setParentLive(live);
      })
      .catch((error) => {
        if (active) setMemberLoadError(errorMessage(error));
      })
      .finally(() => {
        if (active) setLoadingMembers(false);
      });
    return () => {
      active = false;
    };
  }, [form, props.open, props.parentCommunity?.chatId, props.runtimeBindingId]);

  return (
    <DrawerPanel title="Create Community Child Group" open={props.open} onDismiss={props.onClose} width={560} unmountOnClose>
      <Form
        controller={form}
        layout="vertical"
        onValidSubmit={async (values) => {
          if (!props.parentCommunity) return;
          setSaving(true);
          try {
            await api(`/api/v1/communities/${encodeURIComponent(props.parentCommunity.chatId)}/groups`, {
              method: 'POST',
              bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values }
            });
            toast.success('Community child group created.');
            props.onCreated();
          } catch (error) {
            toast.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <p className="operator-form-context">In <strong>{props.parentCommunity?.displayName || props.parentCommunity?.chatId || 'an unavailable community'}</strong>
          {props.parentCommunity?.displayName ? <BodyText type="secondary" copyable={{ text: props.parentCommunity.chatId }}> · {props.parentCommunity.chatId}</BodyText> : null}</p>
        {memberLoadError ? <Alert tone="error" withIcon title="Could not load community members" detail={memberLoadError} /> : null}
        <Field name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Field>
        <Field name="visibility" label="Who can find this group" initialValue="visible">
          <ComboBox options={[{ value: 'visible', label: 'Community members' }, { value: 'hidden', label: 'Group members only' }]} />
        </Field>
        <Field
          name="creatorParticipantIdentityId"
          label="Creator"
          description="This is the sole requested human during standalone creation. Provisioning pauses until WhatsApp confirms that they are actually present."
          rules={[{ required: true, message: 'Choose the group creator.' }]}
        >
          <ComboBox
            searchable
            loading={loadingMembers}
            disabled={Boolean(memberLoadError) || !props.parentCommunity}
            searchField="searchText"
            placeholder="Choose a community member"
            options={creatorOptions}
          />
        </Field>
        <Field
          name="participantWids"
          label="Post-link attendees"
          description="These members are added or privately invited after the child group is linked. Individual failures do not fail child-group creation."
        >
          <StringListInput
            separators={[',', ' ']}
            placeholder="Choose a community member or enter a number/WID"
            options={attendeeOptions}
            loading={loadingMembers}
          />
        </Field>
        <Field name="profileId" label="Bot Profile (optional)"><ComboBox clearable searchable searchField="label" options={props.scopes} /></Field>
        <Button variant="primary" type="submit" busy={saving} disabled={!creatorOptions.length || Boolean(memberLoadError)}>Create child group</Button>
      </Form>
    </DrawerPanel>
  );
}

function communityCreatorOptions(live: LiveDetail | null): Array<{ value: string; label: string; searchText: string }> {
  return uniqueCommunityMemberOptions(live).map((option) => ({
    value: option.identityId,
    label: option.reference ? `${String(option.label)} — ${option.reference}` : String(option.label),
    searchText: option.searchText ?? `${String(option.label)} ${option.reference ?? ''}`
  }));
}

function communityAttendeeOptions(live: LiveDetail | null): Array<{ value: string; label: string; reference?: string; searchText: string }> {
  return uniqueCommunityMemberOptions(live);
}

function uniqueCommunityMemberOptions(live: LiveDetail | null): Array<{
  identityId: string;
  value: string;
  label: string;
  reference?: string;
  searchText: string;
}> {
  const contacts = live?.contacts;
  const byIdentity = new Map<string, {
    identityId: string;
    value: string;
    label: string;
    reference?: string;
    searchText: string;
  }>();
  for (const participant of live?.participants ?? []) {
    if (participant.isBot || !participant.identityId || !participant.wid) continue;
    const displayName = memberDisplayName(participant, contacts);
    byIdentity.set(participant.identityId, {
      identityId: participant.identityId,
      value: participant.wid,
      label: displayName,
      ...(displayName !== participant.wid ? { reference: participant.wid } : {}),
      searchText: `${displayName} ${participant.wid} ${participant.identityId}`
    });
  }
  return [...byIdentity.values()].sort((left, right) => left.label.localeCompare(right.label));
}

export function CreateCommunityDrawer(props: {
  open: boolean;
  runtimeBindingId?: string | undefined;
  onClose: () => void;
  onCreated: () => void;
}): ReactElement {
  const { toast } = useFeedback();
  const form = useFormController();
  const [saving, setSaving] = useState(false);
  return (
    <DrawerPanel title="Create Community" open={props.open} onDismiss={props.onClose} width={560} unmountOnClose>
      <Alert tone="info" withIcon title="Add groups and manage community members after creating the community." />
      <Form
        controller={form}
        layout="vertical"
        className="drawer-form"
        onValidSubmit={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/communities', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            toast.success('Community created.');
            props.onCreated();
          } catch (error) {
            toast.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Field name="title" label="Community name" rules={[{ required: true, message: 'Community name is required.' }]}><Input /></Field>
        <Field name="description" label="Description"><TextArea autoSize={{ minRows: 3, maxRows: 6 }} /></Field>
        <Field name="fixture" label="Test community (fixture)" bindChecked initialValue={false}
          description="Marks it as a test community for every bot; its groups follow it."><Switch /></Field>
        <Button variant="primary" type="submit" busy={saving}>Create community</Button>
      </Form>
    </DrawerPanel>
  );
}

export function groupSelectionForChatId(tree: GroupTreeState, chatId: string): { group: GroupSummary; kind: GroupKind } | null {
  for (const node of tree.communities) {
    if (node.community.chatId === chatId) {
      return { group: node.community, kind: 'community' };
    }
    const announcement = node.announcementGroups.find((group) => group.chatId === chatId);
    if (announcement) {
      return { group: announcement, kind: 'announcement' };
    }
    const child = node.childGroups.find((group) => group.chatId === chatId);
    if (child) {
      return { group: child, kind: 'child' };
    }
  }
  const orphan = tree.orphanChildGroups.find((group) => group.chatId === chatId);
  if (orphan) {
    return { group: orphan, kind: 'orphan' };
  }
  const standalone = tree.standaloneGroups.find((group) => group.chatId === chatId);
  if (standalone) {
    return { group: standalone, kind: 'standalone' };
  }
  const group = tree.groups.find((candidate) => candidate.chatId === chatId);
  return group ? { group, kind: 'standalone' } : null;
}

function groupManagementBody(runtimeBindingId: string | undefined): Record<string, string> {
  return runtimeBindingId ? { runtimeBindingId } : {};
}

function runtimeBindingQuery(runtimeBindingId: string | undefined): string {
  const params = new URLSearchParams();
  if (runtimeBindingId) params.set('runtimeBindingId', runtimeBindingId);
  return params.toString();
}

function kindLabel(kind: GroupKind): string {
  switch (kind) {
    case 'community':
      return 'Community';
    case 'announcement':
      return 'Announcement';
    case 'general':
      return 'General group';
    case 'child':
      return 'Child group';
    case 'orphan':
      return 'Orphan child';
    case 'standalone':
      return 'Group';
  }
}

