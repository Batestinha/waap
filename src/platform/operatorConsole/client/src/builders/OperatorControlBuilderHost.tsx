import { registerStructuredPermissionRenderer } from './StructuredListEditor';
import { ConfiguredTextOwnerContext } from '../components/ConfiguredTextContext';
import { MessageCatalogBuilder } from './MessageCatalogBuilder';
import { TemplateMentionScopeContext, TemplateBuilderCapabilitiesContext } from '../components/TemplateMentionEditor';
import type { ReactElement } from 'react';
import { useEffect, useRef, useState } from 'react';
import { Alert, App, Button, Card, Checkbox, Empty, Input, Radio, Space, Tooltip, Typography } from 'antd';
import { RefreshCw, Search, ShieldAlert, Upload } from 'lucide-react';
import { AssistantPersonalityPanel } from './AssistantPersonalityPanel';
import { AssistantAccountsPanel } from './AssistantAccountsPanel';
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

const ASSISTANT_ALLOWED_PERMISSION = 'assistant.allowed';
const PIWIGO_UPLOAD_PERMISSION = 'piwigo-gallery.upload';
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
