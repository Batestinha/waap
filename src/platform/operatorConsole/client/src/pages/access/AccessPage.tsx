import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, AutoComplete, Avatar, Button, Form, Input, Select, Skeleton, Space, Switch, Typography } from 'antd';
import { KeyRound, RefreshCw, Search, ShieldAlert, ShieldCheck, UserRound, Users } from 'lucide-react';
import { useSearchParams } from 'react-router-dom';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ApiError, errorMessage, runOperatorAction, withQueryParams } from '../../api/client';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  DetailBody, DetailHeader, EmptyState, EntityRow, FactList, FilterBar, RailHeader, RailList, RowIcon, Section, SettingRow, SettingsSection,
  SplitWorkspace, StatusLabel, formatWhen, useIsPhone
} from '../../components/modern';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, rowKey, stringValue, type JsonRecord } from '../../components/value';

type RunAction = ReturnType<typeof useOperatorActionRunner>['runAction'];
type ScopeOption = { value: string; label: string };

const KNOWN_TYPE_LABELS: Record<string, string> = { bot_admin: 'Account owner or subowner', bot_group: 'Group', bot_contact: 'Contact' };
const ACCESS_PLANE_LABELS: Record<string, string> = { bot_admin: 'Account owner or subowner', group_admin: 'WhatsApp Admin', group_member: 'WhatsApp Member' };
const FILTERS = [
  { value: 'all', label: 'Everyone' },
  { value: 'roles', label: 'Has a role' },
  { value: 'subowners', label: 'Subowners' },
  { value: 'admins', label: 'Administrators' }
];

export function AccessPage(props: RoutedPageProps): ReactElement {
  const machineRead = props.page.rendererOptions?.machineRead === true;
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const permissions = useOptionalPageData<Record<string, unknown>>(runtimeBindingId ? withQueryParams(props.page.apiPath, { runtimeBindingId, locale: navigator.language }) : null, props.refreshKey, props.onAuthLost);
  const scopes = useOptionalPageData<unknown[]>(runtimeBindingId && !machineRead ? withQueryParams('/api/v1/scopes/list', { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const workflow = useAccessWorkflowData(props.refreshKey, props.onAuthLost, runtimeBindingId, machineRead);
  const rerender = useCallback(() => {
    permissions.reload();
    workflow.reload();
  }, [permissions, workflow]);
  const actions = useOperatorActionRunner(rerender, runtimeBindingId);

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Choose a bot at the top of the page to manage who can use it." />;
  }
  if (machineRead) {
    return <AsyncBoundary state={permissions}>
      {data => <ReadOnlyRoles roles={asArray(data.roles).map(asRecord)} />}
    </AsyncBoundary>;
  }
  const scopeOptions: ScopeOption[] = asArray(scopes.data).map(asRecord).map(scope => ({ value: stringValue(scope.id), label: stringValue(scope.name, 'Unnamed Bot Profile') }));

  return (
    <>
      <AsyncBoundary state={permissions}>
        {(data) => <>
          {workflow.error ? <Alert type="error" showIcon message="People and access could not be loaded" description={workflow.error} className="access-error" /> : null}
          <AccessWorkspace data={data} workflow={workflow} scopes={scopeOptions} runAction={actions.runAction} />
        </>}
      </AsyncBoundary>
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

export function ReadOnlyRoles({ roles }: { roles: JsonRecord[] }): ReactElement {
  const metadata = new Map(roles.map(role => [stringValue(role.name), role]));
  const groups = roleSelectOptions([...metadata.keys()], metadata);
  return <section className="m-page access-page" aria-label="Roles">
    <Typography.Title level={2}>Roles</Typography.Title>
    {groups.length ? groups.map(group => <Section title={group.label} key={group.label}>
      <dl>{group.options.map(role => <div key={role.value}>
        <dt><Typography.Text strong>{role.label}</Typography.Text></dt>
        <dd>{stringValue(metadata.get(role.value)?.description)}</dd>
      </div>)}</dl>
    </Section>) : <Typography.Text>No roles are available.</Typography.Text>}
  </section>;
}

function AccessWorkspace(props: { data: Record<string, unknown>; workflow: ReturnType<typeof useAccessWorkflowData>; scopes: ScopeOption[]; runAction: RunAction }): ReactElement {
  const phone = useIsPhone();
  const [params, setParams] = useSearchParams();
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState('all');
  const rows = asArray(props.workflow.inventory.rows).map(asRecord);
  const roles = roleNames(props.data, props.workflow.inventory);
  const roleMetadata = new Map(asArray(props.data.roles).map(asRecord).map((role) => [stringValue(role.name), role]));
  const subownerIds = useMemo(() => new Set(props.workflow.subowners.map(row => accountIdentityId(asRecord(row))).filter(Boolean)), [props.workflow.subowners]);
  const subownerWids = useMemo(() => new Set(props.workflow.subowners.map(row => accountWid(asRecord(row))).filter(Boolean)), [props.workflow.subowners]);
  const isSubowner = (row: JsonRecord) => Boolean((accountIdentityId(row) && subownerIds.has(accountIdentityId(row))) || (accountWid(row) && subownerWids.has(accountWid(row))));
  const visible = rows.filter(row => {
    if (filter === 'roles' && !asArray(row.scopesAndRoles).map(asRecord).some(scope => stringValue(scope.roleName) && scope.roleName !== 'none')) return false;
    if (filter === 'subowners' && !isSubowner(row)) return false;
    if (filter === 'admins' && row.accessPlane !== 'group_admin') return false;
    return accountMatchesFilter(row, query);
  }).sort((left, right) => accountDisplayLabel(left).localeCompare(accountDisplayLabel(right)));
  const selectedKey = params.get('person');
  const selected = rows.find(row => personKey(row) === selectedKey);
  const select = (key: string | null) => {
    const next = new URLSearchParams(params);
    if (key) next.set('person', key); else next.delete('person');
    setParams(next);
  };
  return <div className="m-page access-page">
    <SplitWorkspace
      className="access-split"
      railWidth={360}
      hasDetail={Boolean(phone && selected)}
      rail={<>
        <RailHeader title="People" actions={<Button type="text" icon={<RefreshCw size={16} />} aria-label="Refresh contacts and group members" title="Refresh contacts and group members"
          onClick={() => void props.runAction<JsonRecord>({ actionId: 'account.refreshKnownAccounts', successMessage: 'Contacts and group members refreshed.' })} />}>
          <FilterBar query={query} onQuery={setQuery} placeholder="Find a person"
            primary={<Select size="small" value={filter} onChange={setFilter} options={FILTERS} aria-label="Show" className="access-filter" />} />
        </RailHeader>
        <RailList label="People">
          {props.workflow.inventoryLoading && !rows.length ? <div className="access-loading"><Skeleton active avatar paragraph={{ rows: 1 }} /><Skeleton active avatar paragraph={{ rows: 1 }} /><Skeleton active avatar paragraph={{ rows: 1 }} />
            <Typography.Text type="secondary">Collecting contacts and group members. This can take up to a minute.</Typography.Text></div>
          : visible.length ? visible.map((row, index) => {
            const key = personKey(row);
            const roleCount = asArray(row.scopesAndRoles).map(asRecord).filter(scope => stringValue(scope.roleName) && scope.roleName !== 'none').length;
            return <EntityRow key={key || rowKey(row, index)} selected={Boolean(selected && key === personKey(selected))} onClick={() => select(key)}
              leading={<Avatar icon={<UserRound size={16} />}>{initials(accountDisplayLabel(row))}</Avatar>}
              title={accountDisplayLabel(row)}
              subtitle={[phoneLabel(row.phoneNumber) !== accountDisplayLabel(row) ? phoneLabel(row.phoneNumber) : '', accessLabel(row), roleCount ? `${roleCount} ${roleCount === 1 ? 'role' : 'roles'}` : ''].filter(Boolean).join(' · ')}
              meta={isSubowner(row) ? <StatusLabel tone="info">Subowner</StatusLabel> : null} />;
          }) : <EmptyState compact icon={<Search size={22} />} title="Nobody matches" description="Contacts and group members appear here after the bot syncs them." />}
        </RailList>
      </>}
      detail={selected ? <PersonDetail key={personKey(selected)} row={selected} roles={roles} roleMetadata={roleMetadata} scopes={props.scopes} data={props.data}
        subowner={isSubowner(selected)} runAction={props.runAction} onBack={phone ? () => select(null) : undefined} />
        : props.workflow.loading ? <Skeleton active paragraph={{ rows: 6 }} className="access-overview-loading" />
        : <AccessOverview data={props.data} subowners={props.workflow.subowners} subownerChanges={props.workflow.subownerAudit} roles={roles} roleMetadata={roleMetadata} scopes={props.scopes} runAction={props.runAction} />}
    />
  </div>;
}

function AccessOverview(props: { data: Record<string, unknown>; subowners: unknown[]; subownerChanges: unknown[]; roles: string[]; roleMetadata: Map<string, JsonRecord>; scopes: ScopeOption[]; runAction: RunAction }): ReactElement {
  const assignments = asArray(props.data.assignments).map(asRecord);
  const overrides = asArray(props.data.overrides).map(asRecord);
  return <>
    <DetailHeader leading={<RowIcon><ShieldCheck size={18} /></RowIcon>} title="Bot access" subtitle="Who can manage the bot, and what they may do in each Bot Profile." />
    <DetailBody>
      <Section title="Subowners" description="People who can manage this bot like an owner. Make someone a subowner from their page.">
        {props.subowners.length ? <div className="m-list">{props.subowners.map((row, index) => {
          const record = asRecord(row);
          return <EntityRow key={rowKey(record, index)} leading={<Avatar icon={<UserRound size={16} />}>{initials(accountDisplayLabel(record))}</Avatar>}
            title={accountDisplayLabel(record)} subtitle={record.createdAt ? `Since ${formatWhen(stringValue(record.createdAt))}` : undefined} />;
        })}</div> : <EmptyState compact icon={<Users size={20} />} title="No subowners" />}
      </Section>
      {props.subownerChanges.length ? <Section title="Recent subowner changes">
        <div className="m-list">{props.subownerChanges.slice(0, 8).map((row, index) => {
          const record = asRecord(row);
          const granted = stringValue(record.action).includes('grant');
          return <EntityRow key={rowKey(record, index)} leading={<RowIcon tone={granted ? 'ok' : 'warning'}><KeyRound size={16} /></RowIcon>}
            title={`${granted ? 'Made subowner' : 'No longer subowner'}: ${stringValue(record.targetDisplayName ?? record.displayName, phoneLabel(stringValue(record.targetWid).split('@')[0]) ?? 'someone')}`}
            meta={record.createdAt ? formatWhen(stringValue(record.createdAt)) : null} />;
        })}</div>
      </Section> : null}
      <RevokedByPlugins data={props.data} runAction={props.runAction} showPerson />
    </DetailBody>
  </>;
}

/**
 * Permissions plugins revoked (Core API 0.3.77): the operator's switch that lets plugins do it, and every
 * revocation in force, each with Restore. Revocations never change roles or exceptions.
 */
export function RevokedByPlugins(props: { data: Record<string, unknown>; runAction: RunAction; showPerson?: boolean; wid?: string | undefined }): ReactElement | null {
  const allowed = props.data.suspensionsAllowed === true;
  const rows = asArray(props.data.suspensions).map(asRecord)
    .filter(row => !props.wid || stringValue(row.wid) === props.wid);
  if (props.wid && !rows.length) return null;
  const setAllowed = (next: boolean) => void props.runAction({
    actionId: 'permission.suspensions.allow', body: { enabled: next }, confirm: true,
    confirmTitle: next ? 'Let plugins revoke permissions?' : 'Stop plugins revoking permissions?',
    confirmContent: next
      ? 'Plugins that declare it may then revoke people’s permissions in the Bot Profiles where they are enabled, for a while or until restored. Never the owner or subowners.'
      : 'Revocations already in force stay until they end or you restore them.',
    successMessage: next ? 'Plugins may revoke permissions.' : 'Plugins may no longer revoke permissions.'
  });
  const restore = (row: JsonRecord) => void props.runAction({
    actionId: 'permission.suspension.lift', body: { id: stringValue(row.id) }, confirm: true,
    confirmTitle: 'Restore these permissions?', confirmContent: `${revokedPersonLabel(row)} gets back what their roles and exceptions allow.`,
    successMessage: 'Permissions restored.'
  });
  return <Section title="Revoked by plugins" description={props.wid ? 'Permissions a plugin revoked for this person. Their roles and exceptions are unchanged.'
    : 'Plugins that declare it can revoke a person’s permissions for a while or until restored. Their roles and exceptions stay unchanged.'}>
    {props.wid ? null : <SettingRow label="Let plugins revoke permissions" help="Off by default. Never the owner or subowners.">
      <Switch checked={allowed} onChange={setAllowed} aria-label="Let plugins revoke permissions" />
    </SettingRow>}
    {rows.length ? <div className="m-list">{rows.map((row, index) => {
      const permissions = asArray(row.permissions).map(asRecord).map(permission => stringValue(permission.title) || stringValue(permission.action)).join(', ');
      const until = row.endsAt ? `until ${formatWhen(stringValue(row.endsAt))}` : 'until restored';
      return <EntityRow key={rowKey(row, index)} leading={<RowIcon tone="critical"><ShieldAlert size={16} /></RowIcon>}
        title={props.showPerson ? `${revokedPersonLabel(row)}: ${permissions}` : permissions}
        subtitle={[stringValue(row.scopeName), `by ${stringValue(row.pluginName, stringValue(row.pluginId))}`, until, stringValue(row.reason)].filter(Boolean).join(' · ')}
        meta={<Button size="small" onClick={() => restore(row)}>Restore</Button>} />;
    })}</div> : props.wid ? null : <EmptyState compact icon={<ShieldCheck size={20} />} title="Nothing revoked" />}
  </Section>;
}

function revokedPersonLabel(row: JsonRecord): string {
  return stringValue(row.displayName) || phoneLabel(stringValue(row.wid).split('@')[0]) || 'This person';
}

function PersonDetail(props: {
  row: JsonRecord;
  roles: string[];
  roleMetadata: Map<string, JsonRecord>;
  scopes: ScopeOption[];
  data: Record<string, unknown>;
  subowner: boolean;
  runAction: RunAction;
  onBack?: (() => void) | undefined;
}): ReactElement {
  const wid = accountWid(props.row);
  const name = accountDisplayLabel(props.row);
  const personOverrides = asArray(props.data.overrides).map(asRecord).filter(row => [row.targetWid, row.principalWid, row.wid].map(String).includes(wid));
  const permissionOptions = useMemo(() => permissionOptionsFor(props.data), [props.data]);
  const [overrideForm] = Form.useForm();
  const [checkForm] = Form.useForm();
  const confirmFor = (title: string, content: string) => ({ confirm: true, confirmTitle: title, confirmContent: content });
  const scopeLabel = (id: unknown) => props.scopes.find(scope => scope.value === id)?.label ?? (id ? 'A Bot Profile' : 'Everywhere');
  const override = async (actionId: 'permission.allow' | 'permission.deny' | 'permission.clearOverride') => {
    const values = await overrideForm.validateFields();
    const verb = actionId === 'permission.allow' ? 'Always allow' : actionId === 'permission.deny' ? 'Never allow' : 'Remove the exception for';
    await props.runAction({ actionId, body: compactBody({ targetWid: wid, action: values.action, scopeId: values.scopeId, reason: values.reason }),
      ...confirmFor(`${verb} “${values.action}”?`, `For ${name} in ${scopeLabel(values.scopeId)}.`), successMessage: 'Exception saved.' });
  };
  const check = async (actionId: 'permission.effective' | 'permission.whoCan' | 'permission.why' | 'permission.simulate') => {
    const values = compactBody(checkForm.getFieldsValue());
    if (actionId !== 'permission.effective' && !values.action) {
      await checkForm.validateFields(['action']);
      return;
    }
    const body = actionId === 'permission.effective' ? compactBody({ targetWid: wid, scopeId: values.scopeId })
      : actionId === 'permission.whoCan' ? compactBody({ action: values.action, scopeId: values.scopeId })
      : compactBody({ actorWid: wid, action: values.action, scopeId: values.scopeId });
    await props.runAction({ actionId, body, successMessage: 'Checked.' });
  };
  const toggleSubowner = (next: boolean) => void props.runAction({
    actionId: next ? 'subowner.grant' : 'subowner.revoke', body: { targetWids: [wid] },
    ...confirmFor(next ? `Make ${name} a subowner?` : `Stop ${name} being a subowner?`, next ? 'Subowners can manage this bot like an owner.' : `${name} keeps any delegated plugin roles.`),
    successMessage: next ? 'Subowner added.' : 'Subowner removed.'
  });
  const canBeSubowner = isSubownerTargetWid(wid);
  return <>
    <DetailHeader onBack={props.onBack} backLabel="Back to people" leading={<Avatar size={40} icon={<UserRound size={18} />}>{initials(name)}</Avatar>}
      title={name} subtitle={<>{accessLabel(props.row) ? <span>{accessLabel(props.row)}</span> : null}{props.subowner ? <StatusLabel tone="info">Subowner</StatusLabel> : null}</>} />
    <DetailBody>
      <Section>
        <FactList facts={[
          { label: 'Number', value: phoneLabel(props.row.phoneNumber) },
          { label: 'Known as', value: KNOWN_TYPE_LABELS[stringValue(props.row.knownType)] ?? (props.row.knownType ? sentence(stringValue(props.row.knownType)) : null) },
          { label: 'Access comes from', value: ACCESS_PLANE_LABELS[stringValue(props.row.accessPlane)] ?? (props.row.accessPlane ? sentence(stringValue(props.row.accessPlane)) : 'Contacts and group membership') },
          { label: 'WhatsApp ID', value: null, copy: stringValue(props.row.wid) || undefined, technical: true },
          { label: 'Linked ID', value: null, copy: stringValue(props.row.lid) || undefined, technical: true },
          { label: 'Identity', value: null, copy: accountIdentityId(props.row) || undefined, technical: true }
        ]} />
      </Section>
      <SettingsSection title="Managing the bot" description="A subowner can manage this account.">
        <SettingRow label="Subowner" help={canBeSubowner ? 'Can manage this bot like an owner.' : 'Only people can be subowners.'}>
          <Switch checked={props.subowner} disabled={!canBeSubowner} onChange={toggleSubowner} aria-label="Subowner" />
        </SettingRow>
      </SettingsSection>
      <Section title="Exceptions" description="Always allow or never allow one permission, whatever their role says.">
        {personOverrides.length ? <div className="m-list">{personOverrides.map((row, index) => {
          const allow = String(row.effect ?? row.mode ?? row.allow).toLowerCase();
          const allowed = allow === 'allow' || allow === 'true';
          return <EntityRow key={rowKey(row, index)} leading={<RowIcon tone={allowed ? 'ok' : 'critical'}><KeyRound size={16} /></RowIcon>}
            title={stringValue(row.action ?? row.permission, 'Permission')} subtitle={[scopeLabel(row.scopeId), stringValue(row.reason)].filter(Boolean).join(' · ')}
            meta={<StatusLabel tone={allowed ? 'ok' : 'critical'}>{allowed ? 'Always allowed' : 'Never allowed'}</StatusLabel>} />;
        })}</div> : null}
        <Form form={overrideForm} layout="vertical" className="access-override-form">
          <div className="access-form-grid">
            <Form.Item name="action" label="Permission" rules={[{ required: true, message: 'Name a permission' }]}><AutoComplete options={permissionOptions} filterOption placeholder="For example plugin.configure" /></Form.Item>
            <Form.Item name="scopeId" label="Where"><Select allowClear placeholder="Everywhere" options={props.scopes} /></Form.Item>
            <Form.Item name="reason" label="Why (optional)"><Input /></Form.Item>
          </div>
          <Space wrap><Button onClick={() => void override('permission.allow')}>Always allow</Button><Button danger onClick={() => void override('permission.deny')}>Never allow</Button><Button type="text" onClick={() => void override('permission.clearOverride')}>Remove exception</Button></Space>
        </Form>
      </Section>
      <RevokedByPlugins data={props.data} runAction={props.runAction} wid={wid} />
      <Section title="Check access" description="See what this person may do, and why.">
        <Form form={checkForm} layout="vertical">
          <div className="access-form-grid">
            <Form.Item name="action" label="Permission"><AutoComplete options={permissionOptions} filterOption placeholder="Optional for “What can they do”" /></Form.Item>
            <Form.Item name="scopeId" label="Where"><Select allowClear placeholder="Everywhere" options={props.scopes} /></Form.Item>
          </div>
          <Space wrap>
            <Button type="primary" onClick={() => void check('permission.effective')}>What can they do?</Button>
            <Button onClick={() => void check('permission.why')}>Why?</Button>
            <Button onClick={() => void check('permission.simulate')}>Try it</Button>
            <Button type="text" onClick={() => void check('permission.whoCan')}>Who else can?</Button>
          </Space>
        </Form>
      </Section>
    </DetailBody>
  </>;
}

function useAccessWorkflowData(refreshKey: number, onAuthLost: () => void, runtimeBindingId: string | undefined, machineRead = false): {
  inventory: JsonRecord;
  subowners: unknown[];
  subownerAudit: unknown[];
  loading: boolean;
  inventoryLoading: boolean;
  error: string;
  reload: () => void;
} {
  const [inventory, setInventory] = useState<JsonRecord>({});
  const [subowners, setSubowners] = useState<unknown[]>([]);
  const [subownerAudit, setSubownerAudit] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [inventoryLoading, setInventoryLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    if (!runtimeBindingId || machineRead) {
      setInventory({});
      setSubowners([]);
      setSubownerAudit([]);
      setLoading(false);
      setInventoryLoading(false);
      setError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setInventoryLoading(true);
    setError('');
    const fail = (nextError: unknown) => {
      if (nextError instanceof ApiError && nextError.status === 401) {
        onAuthLost();
        return;
      }
      if (!cancelled) setError(errorMessage(nextError));
    };
    // Subowners are quick; the people inventory reads every contact and group member and can take a while.
    void Promise.all([
      runOperatorAction<unknown[]>('subowner.list', { runtimeBindingId }),
      runOperatorAction<unknown[]>('subowner.audit', { limit: 20, runtimeBindingId })
    ])
      .then(([nextSubowners, nextAudit]) => {
        if (cancelled) return;
        setSubowners(asArray(nextSubowners));
        setSubownerAudit(asArray(nextAudit));
      })
      .catch(fail)
      .finally(() => { if (!cancelled) setLoading(false); });
    void runOperatorAction<JsonRecord>('account.list', { runtimeBindingId })
      .then((nextInventory) => { if (!cancelled) setInventory(asRecord(nextInventory)); })
      .catch(fail)
      .finally(() => { if (!cancelled) setInventoryLoading(false); });

    return () => {
      cancelled = true;
    };
  }, [refreshKey, localRefresh, onAuthLost, runtimeBindingId, machineRead]);

  return { inventory, subowners, subownerAudit, loading, inventoryLoading, error, reload };
}

function roleNames(data: Record<string, unknown>, inventory: JsonRecord): string[] {
  return uniqueStrings([...asArray(inventory.roles).map(String), ...asArray(data.roles).map((role) => stringValue(asRecord(role).name)).filter(Boolean)]);
}

export function roleLabel(name: string, metadata: Map<string, JsonRecord>): string {
  return stringValue(metadata.get(name)?.label, name);
}

export function roleSelectOptions(roles: string[], metadata: Map<string, JsonRecord>): Array<{ label: string; options: Array<{ value: string; label: string }> }> {
  const groups = new Map<string, Array<{ value: string; label: string }>>();
  for (const role of roles) {
    const owner = stringValue(metadata.get(role)?.ownerPluginName, 'Built-in roles');
    groups.set(owner, [...(groups.get(owner) ?? []), { value: role, label: roleLabel(role, metadata) }]);
  }
  return [...groups.entries()].map(([label, options]) => ({ label, options }));
}

export function isAdminRole(name: string, metadata: Map<string, JsonRecord>): boolean {
  return metadata.get(name)?.administrator === true;
}

export function scopeAdministratorSummary(scopeId: string, assignments: JsonRecord[], metadata: Map<string, JsonRecord>): string {
  const holders = assignments.filter((row) => row.scopeId === scopeId && isAdminRole(stringValue(row.roleName), metadata));
  return holders.length ? holders.map((row) => `${stringValue(row.principalDisplayName, stringValue(row.principalWid, 'Person'))} · ${roleLabel(stringValue(row.roleName), metadata)}`).join(', ') : 'No assigned administrators';
}

function permissionOptionsFor(data: Record<string, unknown>): Array<{ label: string; options: Array<{ value: string; label: string }> }> {
  const catalog = asArray(data.permissionCatalog).map(asRecord);
  const byOwner = new Map<string, Array<{ value: string; label: string }>>();
  for (const permission of catalog) {
    const action = stringValue(permission.action);
    if (!action) continue;
    const owner = stringValue(permission.ownerPluginName, 'Core permissions');
    byOwner.set(owner, [...(byOwner.get(owner) ?? []), { value: action, label: stringValue(permission.label, action) }]);
  }
  if (!byOwner.size) byOwner.set('Permissions', permissionNames(data).map((value) => ({ value, label: value })));
  return [...byOwner.entries()].map(([label, options]) => ({ label, options }));
}

function permissionNames(data: Record<string, unknown>): string[] {
  const fromRoles = asArray(data.roles).flatMap(role => asArray(asRecord(role).permissions).map(permission => typeof permission === 'string' ? permission : stringValue(asRecord(permission).action ?? asRecord(permission).name)));
  const fromOverrides = asArray(data.overrides).map(row => stringValue(asRecord(row).action ?? asRecord(row).permission));
  return uniqueStrings([...fromRoles, ...fromOverrides]).sort();
}

function compactBody(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== ''));
}

function personKey(account: JsonRecord): string {
  return accountIdentityId(account) || accountWid(account);
}

function accountWid(account: JsonRecord): string {
  return stringValue(account.wid || account.lid || account.targetWid || account.principalWid);
}

function accountIdentityId(account: JsonRecord): string {
  return stringValue(account.identityId || account.principalIdentityId);
}

function accessLabel(account: JsonRecord): string {
  return ACCESS_PLANE_LABELS[stringValue(account.accessPlane)] ?? KNOWN_TYPE_LABELS[stringValue(account.knownType)] ?? '';
}

function accountMatchesFilter(account: JsonRecord, filter: string): boolean {
  const query = filter.trim().toLowerCase();
  if (!query) return true;
  return [accountDisplayLabel(account), account.displayName, account.phoneNumber, account.wid, account.lid, accessLabel(account),
    ...asArray(account.scopesAndRoles).map(asRecord).flatMap(scope => [scope.scopeName, scope.roleName])].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
}

function accountDisplayLabel(account: JsonRecord): string {
  const displayName = readableDisplayNameForRecord(account);
  if (displayName) {
    return displayName;
  }
  return phoneLabel(account.phoneNumber) ?? groupLabelFromWid(accountWid(account)) ?? displayNameForRecord(account, 'Unknown person');
}

function initials(name: string): string {
  const letters = name.replace(/[^\p{L}\s]/gu, ' ').trim().split(/\s+/).filter(Boolean).slice(0, 2).map(word => word[0]?.toUpperCase() ?? '');
  return letters.join('');
}

function sentence(value: string): string {
  const text = value.replace(/[_-]+/g, ' ').trim();
  return text ? text.charAt(0).toUpperCase() + text.slice(1).toLowerCase() : text;
}

function phoneLabel(value: unknown): string | undefined {
  const phoneNumber = stringValue(value).replace(/^\+/, '');
  return /^\d{7,15}$/.test(phoneNumber) ? `+${phoneNumber}` : undefined;
}

function groupLabelFromWid(wid: string): string | undefined {
  const [user = '', server = ''] = wid.split('@', 2);
  if (server !== 'g.us' || !user) {
    return undefined;
  }
  return 'A WhatsApp group';
}

function isSubownerTargetWid(wid: string): boolean {
  const server = wid.split('@', 2)[1];
  return server === 'c.us' || server === 'lid';
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
