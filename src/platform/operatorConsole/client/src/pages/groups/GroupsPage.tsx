import { failedOperationSteps, nativeControlOperationProgress, OperationResultSummary } from './NativeOperationResult';
import { NativeOperationStatus } from './NativeOperationStatus';
import { GroupMembershipActivity } from './GroupMembershipActivity';
import { GroupPhotoInput, NativeTargetPicker } from './nativeControlInputs';
import { WhatsAppInfoPane, type WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';
import { useSearchParams } from 'react-router-dom';
import type { ReactElement, ReactNode } from 'react';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Alert, App, Avatar, Badge, Button, Card, Collapse, Descriptions, Drawer, Empty, Form, Input, Popconfirm, Segmented, Select, Space, Switch, QRCode, Tabs, Tag, Tooltip, Typography } from 'antd';
import { DangerRow, EntityRow, FactList, SettingRow, StatusLabel, sentenceCase } from '../../components/modern';
import { Bell, GitBranch, Link2, MessageSquare, Pencil, Play, Plus, RefreshCw, Settings, Shield, ShieldAlert, Trash2, Users } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceView } from '../../components/ResourceView';
import { stringValue, type JsonRecord } from '../../components/value';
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
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const included = new Set(props.sections ?? []);
  const controls = nativeControlStatesWithCatalogDescriptors(props.nativeControls?.controls ?? [], props.catalogControls)
    .filter(({ descriptor, availability }) =>
      availability.visible && !['planned', 'unsupported'].includes(descriptor.implementation) &&
      (!included.size || included.has(descriptor.section)) &&
      (!props.ids || props.ids.includes(descriptor.id)) && !props.excludeIds?.includes(descriptor.id)
    )
    .sort((left, right) => left.descriptor.section.localeCompare(right.descriptor.section) || left.descriptor.order - right.descriptor.order);
  if (!props.nativeControls) {
    return (
      <Alert
        type="info"
        showIcon
        message={props.live?.liveError
          ? 'These settings need WhatsApp to answer first.'
          : 'Loading WhatsApp settings…'}
      />
    );
  }
  if (!controls.length) return <></>;
  return <Collapse className="whatsapp-info-editors" items={controls.map(control => ({
    key: control.descriptor.id,
      label: control.descriptor.label,
      extra: nativeValueLabel(control),
      children: <NativeControlField chatId={props.chatId} runtimeBindingId={props.runtimeBindingId}
        control={control} defaultValue={props.defaults?.[control.descriptor.id]} live={props.live}
        modal={props.modal} run={props.run} onRetry={props.onRetry} onOperationStarted={props.onOperationStarted} />
    }))} />;
}

function nativeValueLabel({ currentValue, descriptor }: NativeControlState) {
  if (!descriptor.currentValuePaths?.length && descriptor.id !== 'community.groupVisibility') return undefined;
  if (typeof currentValue === 'boolean') return currentValue ? 'On' : 'Off';
  if (typeof currentValue === 'string' || typeof currentValue === 'number') {
    const option = descriptor.schema.enum?.find(option => option.value === String(currentValue))?.label;
    return option ?? (typeof currentValue === 'string' ? sentenceCase(currentValue) : String(currentValue));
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
  modal: ReturnType<typeof App.useApp>['modal'];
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
      props.modal.confirm({
        title: `${descriptor.label}?`,
        content: descriptor.description,
        okText: actionLike ? descriptor.label : 'Confirm',
        okButtonProps: { danger: true },
        onOk: runAndRemember
      });
      return;
    }
    await runAndRemember();
  };

  return (
    <div className="whatsapp-info-editor">
      <Space direction="vertical" size="small" className="full-width">
        <Typography.Text type="secondary">{descriptor.description}</Typography.Text>
        {displayOnly ? <Typography.Text>{draft === 'hidden' ? 'Hidden' : draft === 'visible' ? 'Visible' : 'Unknown'}</Typography.Text> : null}
        {!availability.enabled && !displayOnly ? <Space wrap>
          <Typography.Text type="secondary">{availability.reason ?? 'Unavailable for this target.'}</Typography.Text>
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
        {selectGroup ? <Select aria-label="Visibility of attached group" value={recordValue(draft)?.visibility ?? 'visible'}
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
          loading={submitting}
          danger={descriptor.dangerous}
          icon={descriptor.dangerous ? <ShieldAlert size={15} /> : <Play size={15} />}
          onClick={() => void commit()}
        >
          {actionLike || selectGroup ? descriptor.label : 'Save'}
        </Button> : null}
        {inviteUrl ? <Space direction="vertical">
          <Typography.Text copyable>{inviteUrl}</Typography.Text>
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
    return <Select aria-label={props.descriptor.label} placeholder="Unknown" disabled={props.disabled}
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

export function GroupRegistryPage(props: RoutedPageProps): ReactElement {
  const { message } = App.useApp();
  const [params, setParams] = useSearchParams();
  const [search, setSearch] = useState('');
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId;
  const tree = useOptionalPageData<GroupTreeState>(runtimeBindingId ? withQueryParams('/api/v1/groups/tree', {
    runtimeBindingId, includeInactive: true
  }) : null, props.refreshKey, props.onAuthLost);
  const links = useOptionalPageData<JsonRecord[]>(runtimeBindingId ? withQueryParams('/api/v1/scopes/list', {
    runtimeBindingId
  }) : null, props.refreshKey, props.onAuthLost);
  const groups = tree.data?.groups ?? [];
  const selected = tree.data ? groupSelectionForChatId(tree.data, params.get('chatId') ?? '') : null;
  const options = (links.data ?? []).map(row => ({ value: stringValue(row.id), label: stringValue(row.name), kind: stringValue(row.kind) }));
  const run = async (work: () => Promise<unknown>, success: string) => {
    try {
      const result = await work();
      message.success(success);
      tree.reload();
      links.reload();
      return result;
    } catch (error) {
      message.error(errorMessage(error));
      return undefined;
    }
  };
  return <div className="m-page">
    <Card title="Groups and communities">
      {!runtimeBindingId ? <Alert type="info" message="Choose a WhatsApp account." /> : <>
        <Select className="full-width" aria-label="Group or community" placeholder="Choose a group or community"
          showSearch searchValue={search} onSearch={setSearch} loading={tree.loading} value={selected?.group.chatId}
          optionFilterProp="searchText" options={groups.map(group => ({
            value: group.chatId, label: group.displayName || 'Unnamed group',
            searchText: `${group.displayName} ${group.chatId}`
          }))} onChange={chatId => {
            if (!chatId) return;
            const next = new URLSearchParams(params);
            if (runtimeBindingId) next.set('runtimeBindingId', runtimeBindingId);
            next.set('chatId', chatId);
            setParams(next);
            setSearch('');
          }} />
        {tree.error ? <Alert type="error" message={tree.error} action={<Button onClick={tree.reload}>Retry</Button>} /> : null}
        {selected ? <Tabs key={`${runtimeBindingId}:${selected.group.chatId}`} items={[
          { key: 'links', label: 'Shared Settings', children: <ScopesTab group={selected.group} scopes={options} runtimeBindingId={runtimeBindingId} run={run} /> },
          { key: 'registry', label: 'Registry status', children: <ManagementTab {...selected} runtimeBindingId={runtimeBindingId} run={run} /> }
        ]} /> : null}
      </>}
    </Card>
  </div>;
}

export function GroupDetailWorkspace(props: {
  avatarUrl?: string | undefined;
  parentName?: string | undefined;
  openGroupInfo?: ((id: string, name?: string) => void) | undefined;
  createChild?: (() => void) | undefined;
  groupDirectory?: ((linked: LiveDetail['linkedGroups']) => ReactNode) | undefined;
  chatSettings?: ReactNode;
  selected: { group: GroupSummary; kind: GroupKind } | null;
  runtimeBindingId?: string | undefined;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  onChanged: () => void;
}): ReactElement {
  const { message } = App.useApp();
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
        message.info(`${success} The operation is running in the background.`);
      } else if (operation?.status === 'failed') {
        message.error(operation.error ?? `${success} The operation failed.`);
      } else if (recordValue(result)?.status === 'partial') {
        message.warning('WhatsApp only confirmed part of this operation.');
      } else if (failedSteps.length > 0) {
        message.warning(`${success} ${failedSteps.length} step(s) need attention.`);
      } else {
        message.success(success);
      }
      if (operation?.status !== 'queued' && operation?.status !== 'running') {
        props.onChanged();
        await loadLive();
      }
      return result;
    } catch (error) {
      message.error(errorMessage(error));
      return undefined;
    }
  };

  if (!group || !props.selected) return <></>;
  const targetKind = live?.nativeControls?.targetKind;
  const kind = targetKind === 'community' || targetKind === 'announcement' ? targetKind
    : targetKind === 'general_chat' ? 'general'
    : targetKind === 'community_child' ? 'child' : props.selected.kind;
  return <EmbeddedGroupSettings avatarUrl={props.avatarUrl} group={group} kind={kind} live={live}
    loading={loading} loadLive={loadLive} run={run} runtimeBindingId={props.runtimeBindingId}
    nativeCatalogControls={props.nativeCatalogControls} modal={props.modal} parentName={props.parentName}
    openGroupInfo={props.openGroupInfo} createChild={props.createChild} groupDirectory={props.groupDirectory}
    chatSettings={props.chatSettings} />;
}

function unavailableGroupDetail(previous: LiveDetail | null, failure: LiveDetail): LiveDetail {
  return {
    ...failure,
    metadata: previous?.metadata ?? failure.metadata,
    participants: previous?.participants,
    contacts: previous?.contacts,
    linkedGroups: previous?.linkedGroups,
    nativeControls: undefined,
    capabilities: undefined
  };
}

const ENROLLMENT_LABELS: Record<string, string> = {
  ENROLLED: 'Registered', DISCOVERED: 'Discovered', IGNORED: 'Ignored', LEFT: 'Marked as left'
};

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
  runtimeBindingId?: string | undefined;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
}): ReactElement {
  const { group, live } = props;
  const [submittedOperation, setSubmittedOperation] = useState<unknown>();
  const isCommunity = props.kind === 'community';
  const parent = typeof live?.metadata?.linkedParent === 'string'
    ? live.metadata.linkedParent : group.communityMetadata?.linkedParentChatId;
  const participants = live?.participants;
  const admins = participants?.filter(person => person.isAdmin || person.isSuperAdmin).length;
  const count = participants ? `${participants.length} ${participants.length === 1 ? 'member' : 'members'}` : undefined;
  const groupType = props.kind === 'child' && live?.metadata?.isHidden === true ? 'Hidden group' : kindLabel(props.kind);
  const title = typeof live?.metadata?.displayName === 'string' ? live.metadata.displayName : group.displayName;
  const description = recordValue(live?.metadata?.raw)?.description;
  const retry = () => void props.loadLive();
  const controlProps = {
    chatId: group.chatId, runtimeBindingId: props.runtimeBindingId, live,
    nativeControls: live?.nativeControls, catalogControls: props.nativeCatalogControls,
    modal: props.modal, run: props.run, flat: true, onRetry: retry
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
      content: <MembersTab {...props} /> },
    ...(isCommunity ? [{ id: 'groups', title: 'Groups', icon: GitBranch,
      detail: live?.linkedGroups?.length,
      content: <Space direction="vertical" className="full-width">
        {props.groupDirectory?.(live?.linkedGroups)}
        <Collapse items={[{ key: 'add', label: 'Add group', children: <Space direction="vertical" className="full-width">
          {props.createChild && canCreate ? <Button icon={<Plus size={16} />} onClick={props.createChild}>Create group</Button> : null}
          <NativeControlsPanel {...controlProps} ids={['community.groups.attachExisting']} />
        </Space> }]} />
      </Space> }] : []),
    { id: 'permissions', title: 'Permissions', icon: Shield,
      detail: parentRoleMissing ? 'Community permissions unavailable' : undefined,
      content: <Space direction="vertical" className="full-width">
        {parentRoleMissing ? <Space wrap><Typography.Text type="secondary">Could not read your role in the community.</Typography.Text>
          <Button size="small" loading={props.loading} onClick={retry}>Retry</Button></Space> : null}
        <NativeControlsPanel {...controlProps} sections={PERMISSION_SECTIONS} />
      </Space> },
    { id: 'invite', title: 'Invite link', icon: Link2,
      content: <NativeControlsPanel {...controlProps} ids={INVITE_CONTROLS} /> },
    { id: 'chat-settings', title: isCommunity ? 'WhatsApp Web' : 'Notifications, privacy and media', icon: Bell,
      content: <Space direction="vertical" className="full-width">
        {props.chatSettings}
        {!isCommunity ? <NativeControlsPanel {...controlProps} sections={['Retention & Privacy']} /> : null}
      </Space> },
    ...(props.kind === 'announcement' ? [{ id: 'announcements', title: 'Announcements', icon: MessageSquare,
      content: <NativeControlsPanel {...controlProps} sections={['Announcements']} /> }] : [])
  ];
  return <WhatsAppInfoPane title={title} avatarUrl={props.avatarUrl}
    subtitle={<>{groupType}{parent ? <> in <button type="button" className="whatsapp-info-parent"
      onClick={() => props.openGroupInfo?.(parent, props.parentName)}>{props.parentName ?? 'Community'}</button></> : null}
      {count ? ` · ${count}` : ''}</>}
    description={typeof description === 'string' ? description : undefined}
    loading={props.loading} refresh={retry} pages={pages}
    feedback={live?.liveError ? <Alert type="error" showIcon message={participants ? 'WhatsApp did not answer. Showing the last verified details.' : 'WhatsApp did not answer'} action={<Button onClick={retry}>Retry</Button>} /> : null}
    technical={<Space direction="vertical" className="full-width">
      <Typography.Text copyable>{group.chatId}</Typography.Text>
      {live?.liveError ? <Typography.Text>{live.liveError}</Typography.Text> : null}
      {live?.liveWarnings?.map(warning => <Typography.Text key={warning}>{warning}</Typography.Text>)}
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

function ManagementTab(props: {
  group: GroupSummary;
  kind: GroupKind;
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const { modal } = App.useApp();
  const [savingInheritance, setSavingInheritance] = useState(false);
  const isCommunity = props.kind === 'community' || props.group.communityMetadata?.isCommunity === true;
  const inheritedScopes = (props.group.scopes ?? [])
    .filter((scope) => scope.memberCollection === true && scope.directlyAttached);
  const inheritanceEnabled = props.group.coveragePolicy?.enabled === true;
  const target = groupManagementBody(props.runtimeBindingId);
  const runCommunityPolicyAction = async (body: Record<string, unknown>, success: string) => {
    setSavingInheritance(true);
    try {
      await props.run(
        () => api('/api/v1/operator-console/actions/group.communityInherit', {
          method: 'POST',
          bodyJson: {
            ...target,
            ...body,
            chatId: props.group.chatId,
            confirm: true
          }
        }),
        success
      );
    } finally {
      setSavingInheritance(false);
    }
  };
  const confirmCommunityInheritance = (enabled: boolean) => {
    modal.confirm({
      title: enabled ? 'Enable community inheritance' : 'Disable community inheritance',
      content: enabled
        ? 'Child groups linked to this community will inherit its attached shared settings.'
        : 'Inherited Shared Settings links will be removed from child groups. Direct attachments stay in place.',
      okText: enabled ? 'Enable' : 'Disable',
      okButtonProps: { danger: true },
      onOk: () => runCommunityPolicyAction({ enabled }, enabled ? 'Community inheritance enabled.' : 'Community inheritance disabled.')
    });
  };
  const patchEnrollment = (action: 'ignore' | 'unignore' | 'restore' | 'markLeft', success: string) =>
    props.run(
      () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/enrollment`, {
        method: 'PATCH',
        bodyJson: {
          ...target,
          action,
          displayName: props.group.displayName || props.group.chatId
        }
      }),
      success
    );
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <div className="m-setting-rows">
        <SettingRow label="Status" help="Effective Shared Settings links determine which plugins receive events here.">
          <StatusLabel tone={props.group.enrollmentStatus === 'ENROLLED' ? 'ok' : props.group.enrollmentStatus === 'LEFT' ? 'critical' : 'neutral'}>{ENROLLMENT_LABELS[props.group.enrollmentStatus] ?? props.group.enrollmentStatus}</StatusLabel>
        </SettingRow>
        {isCommunity ? (
          <SettingRow label="Share settings with its groups" help={inheritedScopes.length
            ? `The community's groups use: ${inheritedScopes.map((scope) => scope.name).join(', ')}.`
            : 'Attach a community shared setting to this community first.'}>
              <Switch
                checked={inheritanceEnabled}
                loading={savingInheritance}
                disabled={savingInheritance || (!inheritanceEnabled && inheritedScopes.length === 0)}
                onChange={confirmCommunityInheritance}
                aria-label="Share settings with its groups"
              />
          </SettingRow>
        ) : null}
      </div>
      <Space wrap>
        {props.group.enrollmentStatus === 'IGNORED' ? (
          <Button onClick={() => void patchEnrollment('unignore', 'Group restored from ignored state.')}>Stop ignoring</Button>
        ) : (
          <Button onClick={() => void patchEnrollment('ignore', 'Group ignored.')}>Ignore</Button>
        )}
        {props.group.enrollmentStatus === 'LEFT' ? (
          <Button onClick={() => void patchEnrollment('restore', 'Group restored to discovered state.')}>Restore</Button>
        ) : null}
        <Popconfirm
          title="Mark this group as left?"
          description="Only WABP's records change. The bot does not leave the WhatsApp group."
          okText="Mark left"
          okButtonProps={{ danger: true }}
          onConfirm={() => void patchEnrollment('markLeft', 'Group marked left.')}
        >
          <Button danger>Mark as left</Button>
        </Popconfirm>
      </Space>
    </Space>
  );
}

function MembersTab(props: {
  group: GroupSummary;
  runtimeBindingId?: string | undefined;
  live: LiveDetail | null;
  loading: boolean;
  nativeCatalogControls?: NativeControlDescriptor[] | undefined;
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const [query, setQuery] = useState('');
  const participants = props.live?.participants ?? [];
  const needle = query.trim().toLocaleLowerCase();
  const matches = participants.filter(participant =>
    [memberDisplayName(participant, props.live?.contacts), participant.wid, participant.identityId]
      .some(value => value.toLocaleLowerCase().includes(needle))
  );
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {participants.length ? <Input.Search allowClear aria-label="Search members" placeholder="Search members" value={query} onChange={event => setQuery(event.target.value)} /> : null}
      {matches.length ? (
        <div className="m-list member-list">
          {matches.map((participant) => {
            const displayName = memberDisplayName(participant, props.live?.contacts);
            const phone = /@(s\.whatsapp\.net|c\.us)$/.test(participant.wid) ? `+${participant.wid.split('@')[0]?.split(':')[0]}` : '';
            const named = displayName !== participant.wid;
            return (
              <EntityRow key={participant.identityId}
                leading={<Avatar size={34}>{named ? displayName.replace(/[^\p{L}]/gu, '').slice(0, 1).toUpperCase() : '?'}</Avatar>}
                title={named ? displayName : phone || 'Unknown member'}
                subtitle={[participant.memberTag, named && phone ? phone : ''].filter(Boolean).join(' · ') || undefined}
                meta={participant.isSuperAdmin ? <StatusLabel tone="warning">Owner</StatusLabel> : participant.isAdmin ? <StatusLabel tone="ok">Admin</StatusLabel> : null} />
            );
          })}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description={props.loading ? 'Loading members…' : needle ? 'No matching members' : 'WhatsApp did not send the member list'} />}
      {props.runtimeBindingId && props.live?.capabilities?.botIsMember === true && !props.group.communityMetadata?.isCommunity ? (
        <GroupMembershipActivity runtimeBindingId={props.runtimeBindingId} chatId={props.group.chatId}
          canApprove={props.live.capabilities.canApproveMembers === true}
          contacts={props.live.contacts ?? []} />
      ) : null}
      <NativeControlsPanel
        chatId={props.group.chatId}
        runtimeBindingId={props.runtimeBindingId}
        live={props.live}
        nativeControls={props.live?.nativeControls}
        catalogControls={props.nativeCatalogControls}
        sections={MEMBER_SECTIONS}
        excludeIds={INVITE_CONTROLS}
        modal={props.modal}
        run={props.run}
      />
    </Space>
  );
}

export function ScopesTab(props: {
  group: GroupSummary;
  scopes: ScopeOption[];
  runtimeBindingId?: string | undefined;
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const [form] = Form.useForm<{ scopeId: string }>();
  const attached = props.group.scopes ?? [];
  const directlyAttachedIds = new Set(attached.filter((scope) => scope.directlyAttached).map((scope) => scope.id));
  const available = props.scopes.filter((scope) => !directlyAttachedIds.has(scope.value));
  const target = groupManagementBody(props.runtimeBindingId);
  return (
    <Space direction="vertical" size="middle" className="full-width">
      <Form
        form={form}
        layout="vertical"
        onFinish={(values) => void props.run(async () => {
          await api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/scopes/${encodeURIComponent(values.scopeId)}`, {
            method: 'POST',
            bodyJson: {
              ...target,
              displayName: props.group.displayName || props.group.chatId
            }
          });
          form.resetFields();
        }, 'Shared Settings attached.')}
      >
        <Form.Item name="scopeId" label="Add to Shared Settings" rules={[{ required: true, message: 'Choose a Shared Settings entry.' }]}>
          <Select
            showSearch
            options={available}
            optionFilterProp="label"
            placeholder={available.length ? 'Choose Shared Settings' : 'No other Shared Settings entries'}
          />
        </Form.Item>
        <Button type="primary" htmlType="submit" disabled={!available.length}>Add to Shared Settings</Button>
      </Form>
      {attached.length ? (
        <div className="scope-chip-list">
          {attached.map((scope) => (
            <Space key={scope.id} wrap>
              <Tag>{scope.name} / {scope.kind}</Tag>
              {scope.directlyAttached ? <Tag color="blue">Direct</Tag> : null}
              {scope.inheritedFromCommunityChatId ? (
                <Tag color="purple">
                  Inherited from {scope.inheritedFromCommunityName || scope.inheritedFromCommunityChatId}
                </Tag>
              ) : null}
              {scope.directlyAttached ? (
                <Popconfirm
                  title="Remove this Shared Settings link?"
                  description={scope.inheritedFromCommunityChatId
                    ? 'The direct attachment will be removed, but the group will remain covered through community inheritance.'
                    : attached.length === 1
                      ? 'This removes the last link and stops regular plugin dispatch for the group.'
                      : 'This Shared Settings entry will stop covering the group.'}
                  okText="Detach"
                  okButtonProps={{ danger: true }}
                  onConfirm={() => void props.run(
                    () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/scopes/${encodeURIComponent(scope.id)}?${runtimeBindingQuery(props.runtimeBindingId)}`, { method: 'DELETE' }),
                    scope.inheritedFromCommunityChatId ? 'Direct attachment removed; inherited coverage remains.' : 'Shared Settings link removed.'
                  )}
                >
                  <Button size="small" danger icon={<Trash2 size={14} />}>Detach</Button>
                </Popconfirm>
              ) : null}
            </Space>
          ))}
        </div>
      ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No Shared Settings linked" />}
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
  modal: ReturnType<typeof App.useApp>['modal'];
  run: (work: () => Promise<unknown>, success: string) => Promise<unknown | undefined>;
}): ReactElement {
  const confirm = (title: string, content: string, work: () => Promise<unknown>, success: string) => {
    props.modal.confirm({
      title,
      content,
      okText: title,
      okButtonProps: { danger: true },
      onOk: () => props.run(work, success)
    });
  };
  return (
    <Space direction="vertical" size="middle" className="full-width">
      {props.kind !== 'community' && props.live?.capabilities?.botIsMember === true ? <DangerRow title="Exit group" description="The bot's WhatsApp account leaves the group." action={<Button danger disabled={Boolean(props.operationPending)} icon={<Trash2 size={15} />} onClick={() => confirm(
        'Exit group',
        'The bot\'s WhatsApp account leaves this group. You can add it back from WhatsApp.',
        () => api(`/api/v1/groups/${encodeURIComponent(props.group.chatId)}/leave`, { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId } }),
        'Group left.'
      )}>Exit group</Button>} /> : null}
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
        modal={props.modal}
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
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  useEffect(() => {
    if (props.open) {
      form.resetFields();
    }
  }, [form, props.open]);
  return (
    <Drawer title="Create Group" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/groups', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            message.success('Group created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Form.Item name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Form.Item>
        <Form.Item name="participantWids" label="Initial members"><StringListInput tokenSeparators={[',', ' ']} placeholder="Known contact, phone, or WID" /></Form.Item>
        <Form.Item name="scopeId" label="Shared Settings (optional)"><Select allowClear showSearch optionFilterProp="label" options={props.scopes} /></Form.Item>
        <Form.Item name="autoSendInviteV4" label="Send private invite when direct add is blocked" valuePropName="checked" initialValue><Switch /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>Create group</Button>
      </Form>
    </Drawer>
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
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [parentLive, setParentLive] = useState<LiveDetail | null>(null);
  const [memberLoadError, setMemberLoadError] = useState<string | null>(null);
  const creatorOptions = useMemo(() => communityCreatorOptions(parentLive), [parentLive]);
  const attendeeOptions = useMemo(() => communityAttendeeOptions(parentLive), [parentLive]);

  useEffect(() => {
    form.resetFields();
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
    <Drawer title="Create Community Child Group" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Form
        form={form}
        layout="vertical"
        onFinish={async (values) => {
          if (!props.parentCommunity) return;
          setSaving(true);
          try {
            await api(`/api/v1/communities/${encodeURIComponent(props.parentCommunity.chatId)}/groups`, {
              method: 'POST',
              bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values }
            });
            message.success('Community child group created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Descriptions size="small" column={1} className="operator-form-context">
          <Descriptions.Item label="Parent community">{props.parentCommunity?.displayName || props.parentCommunity?.chatId || 'Unavailable'}</Descriptions.Item>
          {props.parentCommunity?.displayName ? <Descriptions.Item label="Reference">{props.parentCommunity.chatId}</Descriptions.Item> : null}
        </Descriptions>
        {memberLoadError ? <Alert type="error" showIcon message="Could not load community members" description={memberLoadError} /> : null}
        <Form.Item name="title" label="Group name" rules={[{ required: true, message: 'Group name is required.' }]}><Input /></Form.Item>
        <Form.Item name="visibility" label="Who can find this group" initialValue="visible">
          <Select options={[{ value: 'visible', label: 'Community members' }, { value: 'hidden', label: 'Group members only' }]} />
        </Form.Item>
        <Form.Item
          name="creatorParticipantIdentityId"
          label="Creator"
          extra="This is the sole requested human during standalone creation. Provisioning pauses until WhatsApp confirms that they are actually present."
          rules={[{ required: true, message: 'Choose the group creator.' }]}
        >
          <Select
            showSearch
            loading={loadingMembers}
            disabled={Boolean(memberLoadError) || !props.parentCommunity}
            optionFilterProp="searchText"
            placeholder="Choose a community member"
            options={creatorOptions}
          />
        </Form.Item>
        <Form.Item
          name="participantWids"
          label="Post-link attendees"
          extra="These members are added or privately invited after the child group is linked. Individual failures do not fail child-group creation."
        >
          <StringListInput
            tokenSeparators={[',', ' ']}
            placeholder="Choose a community member or enter a phone/WID"
            options={attendeeOptions}
            loading={loadingMembers}
          />
        </Form.Item>
        <Form.Item name="scopeId" label="Shared Settings (optional)"><Select allowClear showSearch optionFilterProp="label" options={props.scopes} /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving} disabled={!creatorOptions.length || Boolean(memberLoadError)}>Create child group</Button>
      </Form>
    </Drawer>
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
  const { message } = App.useApp();
  const [form] = Form.useForm();
  const [saving, setSaving] = useState(false);
  return (
    <Drawer title="Create Community" open={props.open} onClose={props.onClose} width={560} destroyOnClose>
      <Alert type="info" showIcon message="Add groups and manage community members after creating the community." />
      <Form
        form={form}
        layout="vertical"
        className="drawer-form"
        onFinish={async (values) => {
          setSaving(true);
          try {
            await api('/api/v1/communities', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, ...values } });
            message.success('Community created.');
            props.onCreated();
          } catch (error) {
            message.error(errorMessage(error));
          } finally {
            setSaving(false);
          }
        }}
      >
        <Form.Item name="title" label="Community name" rules={[{ required: true, message: 'Community name is required.' }]}><Input /></Form.Item>
        <Form.Item name="description" label="Description"><Input.TextArea autoSize={{ minRows: 3, maxRows: 6 }} /></Form.Item>
        <Button type="primary" htmlType="submit" loading={saving}>Create community</Button>
      </Form>
    </Drawer>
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

