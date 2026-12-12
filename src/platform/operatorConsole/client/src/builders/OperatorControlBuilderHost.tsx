import { controlConfigPath, listPermissions, registerStructuredPermissionRenderer, useStructuredListLayout } from './StructuredListEditor';
import { structuredGet, structuredSet } from '../../../../../../packages/plugin-sdk/src/structured-list';
import { PluginRoles } from './PluginRoles';
import { ConfiguredTextOwnerContext, resolveSourceTextTree } from '../components/ConfiguredTextContext';
import { MessageCatalogBuilder } from './MessageCatalogBuilder';
import { TemplateMentionScopeContext, TemplateBuilderCapabilitiesContext } from '../components/TemplateMentionEditor';
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Checkbox, Collapse, Empty, Input, Radio, Space, Tooltip, Typography } from 'antd';
import { RefreshCw, Search, ShieldAlert, Upload } from 'lucide-react';
import { AssistantPersonalityPanel } from './AssistantPersonalityPanel';
import { AssistantReplyMode } from './AssistantReplyMode';
import { StickerGalleryPanel } from './StickerGalleryPanel';
import { useOptionalPageData } from '../app/hooks';
import { api, errorMessage, runOperatorAction, withQueryParams } from '../api/client';
import { AsyncBoundary } from '../components/AsyncState';
import { permissionAccessRows } from './permissionAccessState';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, stringValue, type JsonRecord } from '../components/value';
import type { ControlValueResponse } from '../types';
import {
  operatorControlBuilder,
  registerOperatorControlBuilder,
  type OperatorControlBuilderProps,
  type OperatorControlBuilderSaveOptions
} from './operatorControlBuilderRegistry';

registerOperatorControlBuilder('generic.plugin-roles.v1', props => <PluginRoles {...props} />);
registerOperatorControlBuilder('generic.operation-permissions.v1', props => <PluginOperationPermissions {...props} />);
// generic.structured-list.v1 permission fields use the same permission editor, for the plugin's own action.
registerStructuredPermissionRenderer((permission) => <PluginActionPermissionAssignment pluginId={permission.pluginId}
  profileKey={permission.itemKey} profilePermissionAction={permission.savedAction} draftPermissionAction={permission.action} label={permission.label}
  scopeMemberAccess={permission.memberAccess ?? false} scopeId={stringValue(permission.context.scopeId)}
  runtimeBindingId={stringValue(permission.context.runtimeBindingId)} refreshKey={permission.refreshKey} onAuthLost={permission.onAuthLost}
  scopeMemberAccessSaving={false} onScopeMemberAccessChange={permission.onMemberAccessChange ?? (async () => {})} onBeforeApply={permission.onBeforeApply} />);
registerOperatorControlBuilder('generic.message-catalog.v1', props => <MessageCatalogBuilder {...props} />);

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

registerOperatorControlBuilder('official.nl-assistant.reply-mode.v1', props => <AssistantReplyMode {...props} />);
// Older installed descriptors still use the original builder ID.
registerOperatorControlBuilder('official.nl-assistant.accounts.v1', props => <AssistantReplyMode {...props} />);

export function OperatorControlBuilderHost(props: {
  context: JsonRecord;
  config: JsonRecord;
  controls: ControlValueResponse[];
  builderControls: ControlValueResponse[];
  refreshKey: number;
  onAuthLost: () => void;
  onChanged: () => void;
  onControlReadback?: ((control: ControlValueResponse) => void) | undefined;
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
          onControlReadback={props.onControlReadback}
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
  const permissions = useOptionalPageData<JsonRecord>(scopeId && runtimeBindingId
    ? withQueryParams('/api/v1/permissions', { runtimeBindingId, filter: scopeId, scopeId }) : null,
    props.refreshKey, props.onAuthLost);
  const operations = asArray(props.control.descriptor.defaultValue).map(asRecord);
  const lists = props.controls.filter(control => control.descriptor.ui.builderId === 'generic.structured-list.v1');
  return <AsyncBoundary state={permissions}>{data => <Space direction="vertical" className="full-width">
    {operations.map(operation => {
      const path = stringValue(operation.allowScopeMembersConfigPath);
      return <PermissionRow key={stringValue(operation.id)} {...props} data={data} loading={permissions.loading} reload={permissions.reload}
        action={stringValue(operation.action)} title={stringValue(operation.title)} description={stringValue(operation.description)}
        scopeMemberAccess={operation.defaultAccess === 'scope-member' || Boolean(path) && structuredGet(props.config, path) === true}
        pluginEnablementRequired={operation.defaultAccess !== 'bot-admin'}
        requireMembership={operation.requiresScopeMembership === true || operation.defaultAccess === 'scope-member'}
        resourceVisibility={operation.defaultAccess === 'resource-visibility'}
        memberToggles={path ? [{ key: path, label: 'Every current member', checked: structuredGet(props.config, path) === true,
          onChange: async enabled => { await props.onConfigSaved(structuredSet(props.config, path, enabled), '', { reloadControls: false, changedConfigPaths: [path] }); } }] : []} />;
    })}
    {lists.map(control => <ListPermissionRows key={control.descriptor.id} {...props} control={control} data={data}
      loading={permissions.loading} reload={permissions.reload} />)}
  </Space>}</AsyncBoundary>;
}

interface PermissionInventory { data: JsonRecord; loading: boolean; reload: () => void; }

/** Permissions a list's items carry (for example who may create each kind of event), one row per permission. */
function ListPermissionRows(props: OperatorControlBuilderProps & PermissionInventory): ReactElement | null {
  const layout = useStructuredListLayout(props);
  if (!layout) return null;
  const path = controlConfigPath(props);
  return <>{listPermissions(layout, asArray(asRecord(resolveSourceTextTree(props.config))[path]).map(asRecord)).map(row => <PermissionRow key={row.action} {...props}
    action={row.action} title={row.title} description={row.description} requireMembership
    scopeMemberAccess={row.members.length > 0 && row.members.every(member => member.allowed)}
    memberToggles={row.members.map(member => ({ key: member.id, label: row.members.length > 1 ? `Every current member: ${member.label}` : 'Every current member', checked: member.allowed,
      onChange: async enabled => {
        const items = asArray(props.config[path]).map(asRecord).map(item =>
          String(structuredGet(item, layout.item.idPath) ?? '') === member.id ? structuredSet(item, member.path, enabled) : item);
        await props.onConfigSaved({ ...props.config, [path]: items }, '', { reloadControls: false, changedConfigPaths: [path] });
      } }))} />)}</>;
}

function PermissionRow(props: OperatorControlBuilderProps & PermissionInventory & {
  action: string; title: string; description: string; scopeMemberAccess: boolean;
  requireMembership?: boolean | undefined; pluginEnablementRequired?: boolean | undefined; resourceVisibility?: boolean | undefined;
  memberToggles: Array<{ key: string; label: string; checked: boolean; onChange: (enabled: boolean) => Promise<void> }>;
}): ReactElement {
  const scopeId = stringValue(props.context.scopeId);
  const pluginId = stringValue(props.context.pluginId);
  const inventory = asRecord(props.data.scopeAccess);
  const overrides = asArray(props.data.overrides).map(asRecord).filter(row => row.scopeId === scopeId && row.permissionAction === props.action);
  const accounts = eventPermissionAccounts(inventory, overrides, scopeId);
  const members = permissionAccessRows({ accounts, overrides, action: props.action,
    explicitIdentityIds: eventPermissionSelection(props.action, accounts, overrides), allowScopeMembers: props.scopeMemberAccess,
    requireMembership: props.requireMembership, resourceVisibility: props.resourceVisibility,
    pluginEnabled: props.pluginEnablementRequired === false || asArray(inventory.enabledPluginIds).includes(pluginId)
  }).filter(row => row.currentMember);
  return <Collapse className="permission-row" items={[{ key: props.action,
    label: <Space wrap size="small"><Typography.Text strong>{props.title}</Typography.Text>
      <Typography.Text type="secondary">{members.filter(row => row.allowed).length} of {members.length} members</Typography.Text></Space>,
    children: <Space direction="vertical" size="middle" className="full-width">
      {props.description ? <Typography.Text type="secondary">{props.description}</Typography.Text> : null}
      {props.memberToggles.map(toggle => <EffectiveScopeMembershipToggle key={toggle.key} checked={toggle.checked} label={toggle.label}
        successMessage="Access saved." onChange={toggle.onChange} />)}
      <DesiredPermissionSelector action={props.action} pluginId={pluginId} scopeAccess={inventory} scopeMemberAccess={props.scopeMemberAccess}
        pluginEnablementRequired={props.pluginEnablementRequired} requireMembership={props.requireMembership} resourceVisibility={props.resourceVisibility}
        accounts={accounts} overrides={overrides} scopeId={scopeId} runtimeBindingId={stringValue(props.context.runtimeBindingId)}
        inventoryLoading={props.loading} countShown subjectLabel={props.title} reason={props.title} successMessage="Access saved." onApplied={props.reload} />
    </Space> }]} />;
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
  /** The surrounding row already shows how many members have access. */
  countShown?: boolean | undefined;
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

  const applyPermissionSelection = () => {
    const selection = desiredIdentityIds;
    if (permissionConfirmOpen.current || saveInFlight.current) {
      return;
    }
    if (!previousAction && JSON.stringify(selection) === JSON.stringify(currentSelection)) {
      return;
    }
    permissionConfirmOpen.current = true;
    modal.confirm({
      title: `Apply ${props.subjectLabel.toLowerCase()}`,
      content: previousAction
        ? `Replace explicit ALLOW overrides for ${props.action} with the ${selection.length} selected identities and atomically clear overrides for ${previousAction}?`
        : `Apply ${selection.length} explicit grants for ${props.action}? Access through this Bot Profile and assigned roles remains active.`,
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
      {changed || !props.countShown ? <Typography.Text strong>
        {changed ? 'Draft: ' : ''}{allowedCount} of {members.length} current members have access
      </Typography.Text> : null}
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
                }}>{eventAccountLabel(row.account)}</Checkbox>
            </Tooltip>
            <Typography.Text type="secondary">{row.source}{row.explicit && row.source !== 'Explicit grant' ? ' · explicit grant saved' : ''}</Typography.Text>
          </div>
        ))}
        {!visibleRows.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching members" /> : null}
      </div>
      {changed ? (
        <Space wrap>
          <Button type="primary" icon={<ShieldAlert size={15} />} loading={saving} disabled={props.inventoryLoading || saving}
            onClick={() => applyPermissionSelection()}>Apply permission changes</Button>
          <Button disabled={saving} onClick={() => setDraftSelection(currentSelection)}>Discard</Button>
          <Typography.Text type="warning">Not applied yet</Typography.Text>
        </Space>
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
          description={props.inventoryLoading ? 'Loading accounts' : 'No WhatsApp accounts with canonical identities found in this Bot Profile'}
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
      title: `${nextValue ? 'Enable' : 'Disable'} access through group membership?`,
      content: nextValue
        ? 'Give access to current members of the groups covered by this Bot Profile. Access follows changes in group membership.'
        : 'Only explicit grants and other applicable permissions will continue to grant access.',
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
        {props.saving || saving ? 'Saving access through group membership…' : props.label}
      </Checkbox>
      <Typography.Text type="secondary">
        Includes people who join later and ends when they leave. People chosen below keep their own access.
      </Typography.Text>
      {saveError ? (
        <Alert type="error" showIcon message="Access through group membership was not saved" description={saveError} />
      ) : null}
    </Space>
  );
}

function PluginActionPermissionAssignment(props: {
  pluginId: string;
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
              pluginId={props.pluginId}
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
              label="Every current member"
              successMessage="Event creation access through group membership saved."
              onChange={props.onScopeMemberAccessChange}
            />
          </>
        )}
      </AsyncBoundary>
    </Space>
  );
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
