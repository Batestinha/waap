import type { ReactElement } from 'react';
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Alert, Button, Card, Checkbox, Empty, Form, Input, Select, Space, Spin, Tabs, Typography } from 'antd';
import { RefreshCw } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { useOperatorActionRunner } from '../../app/useOperatorActionRunner';
import { ApiError, errorMessage, runOperatorAction, withQueryParams } from '../../api/client';
import { ActionResultDrawer } from '../../components/ActionResultDrawer';
import { AsyncBoundary } from '../../components/AsyncState';
import { ResourceList } from '../../components/ResourceList';
import { asArray, asRecord, displayNameForRecord, readableDisplayNameForRecord, rowKey, searchableText, stringValue, type JsonRecord } from '../../components/value';

export function AccessPage(props: RoutedPageProps): ReactElement {
  const runtimeBindingId = props.runtimeContext.selectedRuntimeBindingId || undefined;
  const permissions = useOptionalPageData<Record<string, unknown>>(runtimeBindingId ? withQueryParams(props.page.apiPath, { runtimeBindingId }) : null, props.refreshKey, props.onAuthLost);
  const workflow = useAccessWorkflowData(props.refreshKey, props.onAuthLost, runtimeBindingId);
  const rerender = useCallback(() => {
    permissions.reload();
    workflow.reload();
  }, [permissions, workflow]);
  const actions = useOperatorActionRunner(rerender, runtimeBindingId);

  if (!runtimeBindingId) {
    return <Alert type="info" showIcon message="Select a bot in the header to manage access and permissions." />;
  }

  return (
    <>
      <AsyncBoundary state={permissions}>
        {(data) => {
          const roles = roleNames(data, workflow.inventory);
          return (
            <Tabs
              items={[
                {
                  key: 'known-accounts',
                  label: 'Known Accounts',
                  children: (
                    <AccessWorkflowFrame workflow={workflow}>
                      <KnownAccountsPanel inventory={workflow.inventory} roles={roles} runAction={actions.runAction} />
                    </AccessWorkflowFrame>
                  )
                },
                {
                  key: 'subowners',
                  label: 'Subowners',
                  children: (
                    <AccessWorkflowFrame workflow={workflow}>
                      <SubownerPanel
                        rows={workflow.subowners}
                        auditRows={workflow.subownerAudit}
                        inventory={workflow.inventory}
                        runAction={actions.runAction}
                      />
                    </AccessWorkflowFrame>
                  )
                },
                {
                  key: 'tools',
                  label: 'Permission Tools',
                  children: <PermissionToolsPanel roles={roles} runAction={actions.runAction} />
                },
                {
                  key: 'inventory',
                  label: 'Inventory',
                  children: <InventoryTabs data={data} inventory={workflow.inventory} />
                }
              ]}
            />
          );
        }}
      </AsyncBoundary>
      <ActionResultDrawer result={actions.result} onClose={() => actions.setResult(null)} />
    </>
  );
}

function useAccessWorkflowData(refreshKey: number, onAuthLost: () => void, runtimeBindingId: string | undefined): {
  inventory: JsonRecord;
  subowners: unknown[];
  subownerAudit: unknown[];
  loading: boolean;
  error: string;
  reload: () => void;
} {
  const [inventory, setInventory] = useState<JsonRecord>({});
  const [subowners, setSubowners] = useState<unknown[]>([]);
  const [subownerAudit, setSubownerAudit] = useState<unknown[]>([]);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [localRefresh, setLocalRefresh] = useState(0);
  const reload = useCallback(() => setLocalRefresh((value) => value + 1), []);

  useEffect(() => {
    if (!runtimeBindingId) {
      setInventory({});
      setSubowners([]);
      setSubownerAudit([]);
      setLoading(false);
      setError('');
      return;
    }
    let cancelled = false;
    setLoading(true);
    setError('');
    void Promise.all([
      runOperatorAction<unknown[]>('subowner.list', { runtimeBindingId }),
      runOperatorAction<unknown[]>('subowner.audit', { limit: 20, runtimeBindingId }),
      runOperatorAction<JsonRecord>('account.list', { runtimeBindingId })
    ])
      .then(([nextSubowners, nextAudit, nextInventory]) => {
        if (cancelled) return;
        setSubowners(asArray(nextSubowners));
        setSubownerAudit(asArray(nextAudit));
        setInventory(asRecord(nextInventory));
      })
      .catch((nextError) => {
        if (nextError instanceof ApiError && nextError.status === 401) {
          onAuthLost();
          return;
        }
        if (!cancelled) setError(errorMessage(nextError));
      })
      .finally(() => {
        if (!cancelled) setLoading(false);
      });

    return () => {
      cancelled = true;
    };
  }, [refreshKey, localRefresh, onAuthLost, runtimeBindingId]);

  return { inventory, subowners, subownerAudit, loading, error, reload };
}

function AccessWorkflowFrame(props: { workflow: ReturnType<typeof useAccessWorkflowData>; children: ReactElement }): ReactElement {
  if (props.workflow.loading && !Object.keys(props.workflow.inventory).length) {
    return <Card><Spin /></Card>;
  }
  if (props.workflow.error) {
    return <Alert type="error" showIcon message="Unable to load access workflow data" description={props.workflow.error} />;
  }
  return props.children;
}

function SubownerPanel(props: {
  rows: unknown[];
  auditRows: unknown[];
  inventory: JsonRecord;
  runAction: ReturnType<typeof useOperatorActionRunner>['runAction'];
}): ReactElement {
  const accounts = asArray(props.inventory.rows).map(asRecord).filter((account) => isSubownerTargetWid(accountWid(account)));
  const [filter, setFilter] = useState('');
  const [selectedWids, setSelectedWids] = useState<string[]>([]);
  const activeSubownerIdentityIds = useMemo(() => new Set(
    props.rows.map((row) => accountIdentityId(asRecord(row))).filter(Boolean)
  ), [props.rows]);
  const filteredAccounts = accounts.filter((account) => accountMatchesFilter(account, filter));

  const toggle = (wid: string, checked: boolean) => {
    setSelectedWids((current) => checked ? uniqueStrings([...current, wid]) : current.filter((value) => value !== wid));
  };
  const run = async (actionId: 'subowner.grant' | 'subowner.revoke') => {
    if (!selectedWids.length) return;
    const verb = actionId === 'subowner.grant' ? 'Make' : 'Revoke';
    const result = await props.runAction<JsonRecord>({
      actionId,
      body: { targetWids: selectedWids },
      confirm: true,
      confirmTitle: `${verb} subowner`,
      confirmContent: `${verb} ${selectedWids.length} selected account${selectedWids.length === 1 ? '' : 's'}?`,
      successMessage: `${verb} subowner completed.`
    });
    if (result) setSelectedWids([]);
  };

  return (
    <div className="page-stack">
      <div className="page-grid two-column access-summary-grid">
        <Card title="Active Subowners"><ResourceList rows={props.rows} preferredColumns={['displayName', 'wid', 'lid', 'createdAt']} /></Card>
        <Card title="Recent Subowner Audit"><ResourceList rows={props.auditRows} preferredColumns={['action', 'targetWid', 'actorWid', 'createdAt']} /></Card>
      </div>
      <Card title="Account Picker">
        <Space direction="vertical" size="middle" className="full-width">
          <Input.Search placeholder="Display name, WID, or LID" value={filter} onChange={(event) => setFilter(event.target.value)} allowClear />
          <div className="account-picker-list">
            {filteredAccounts.map((account, index) => {
              const wid = accountWid(account);
              const identityId = accountIdentityId(account);
              const label = accountDisplayLabel(account);
              const reference = accountReference(account);
              return (
                <label className="account-picker-row" key={identityId || wid || rowKey(account, index)}>
                  <Checkbox disabled={!wid} checked={Boolean(wid && selectedWids.includes(wid))} onChange={(event) => wid ? toggle(wid, event.target.checked) : undefined} />
                  <span className="account-picker-main">
                    <Typography.Text strong>{label}</Typography.Text>
                    {reference && reference !== label ? <Typography.Text type="secondary">{reference}</Typography.Text> : null}
                  </span>
                  <Space wrap size={4}>
                    {account.knownType ? <Typography.Text code>{stringValue(account.knownType)}</Typography.Text> : null}
                    {account.accessPlane ? <Typography.Text code>{stringValue(account.accessPlane)}</Typography.Text> : null}
                    {identityId && activeSubownerIdentityIds.has(identityId) ? <Typography.Text type="success">subowner</Typography.Text> : null}
                  </Space>
                </label>
              );
            })}
            {!filteredAccounts.length ? <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching accounts" /> : null}
          </div>
          <Space wrap>
            <Button type="primary" disabled={!selectedWids.length} onClick={() => void run('subowner.grant')}>Make subowner</Button>
            <Button danger disabled={!selectedWids.length} onClick={() => void run('subowner.revoke')}>Revoke subowner</Button>
          </Space>
        </Space>
      </Card>
    </div>
  );
}

function KnownAccountsPanel(props: { inventory: JsonRecord; roles: string[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const rows = asArray(props.inventory.rows).map(asRecord);
  const knownTypes = stringList(props.inventory.knownTypes);
  const accessPlanes = stringList(props.inventory.accessPlanes);
  const [filter, setFilter] = useState('');
  const normalizedFilter = filter.trim().toLowerCase();
  const filteredRows = normalizedFilter
    ? rows.filter((account) => searchableText(account).toLowerCase().includes(normalizedFilter))
    : rows;
  const runKnownAccountAction = (actionId: string, body: Record<string, unknown>, label: string) => props.runAction({
    actionId,
    body,
    confirm: true,
    confirmTitle: `Change ${label}`,
    confirmContent: `Apply ${label} change for ${stringValue(body.wid, 'this account')}?`,
    successMessage: `${label} saved.`
  });

  return (
    <Card title="Known Accounts" extra={<Button icon={<RefreshCw size={16} />} onClick={() => void props.runAction<JsonRecord>({ actionId: 'account.refreshKnownAccounts', successMessage: 'Known accounts refreshed.' })}>Refresh contacts & group members</Button>}>
      <Space direction="vertical" size="middle" className="full-width">
        <Input.Search placeholder="Search by display name, WID, LID, scope, or role" value={filter} onChange={(event) => setFilter(event.target.value)} allowClear />
        {filteredRows.length ? (
          <div className="resource-list known-account-list">
            {filteredRows.map((row, index) => (
              <KnownAccountCard
                key={rowKey(row, index)}
                row={row}
                roles={props.roles}
                knownTypes={knownTypes}
                accessPlanes={accessPlanes}
                runKnownAccountAction={runKnownAccountAction}
              />
            ))}
          </div>
        ) : <Empty image={Empty.PRESENTED_IMAGE_SIMPLE} description="No matching accounts" />}
      </Space>
    </Card>
  );
}

function KnownAccountCard(props: {
  row: JsonRecord;
  roles: string[];
  knownTypes: string[];
  accessPlanes: string[];
  runKnownAccountAction: (actionId: string, body: Record<string, unknown>, label: string) => Promise<unknown>;
}): ReactElement {
  const wid = accountWid(props.row);
  const scopes = asArray(props.row.scopesAndRoles).map(asRecord);
  return (
    <article className="resource-list-item known-account-card">
      <div className="resource-list-heading">
        <div className="resource-list-title">
          <Typography.Text strong>{accountDisplayLabel(props.row)}</Typography.Text>
          <Typography.Text type="secondary">{accountReference(props.row) || 'No account ID'}</Typography.Text>
        </div>
        <Space wrap size={4}>
          {props.row.knownType ? <Typography.Text code>{stringValue(props.row.knownType)}</Typography.Text> : null}
          {props.row.accessPlane ? <Typography.Text code>{stringValue(props.row.accessPlane)}</Typography.Text> : null}
        </Space>
      </div>
      <dl className="resource-list-fields">
        <div className="resource-list-field">
          <dt>Known Type</dt>
          <dd>
            <Select
              className="full-width"
              disabled={!wid || !props.knownTypes.length}
              value={stringValue(props.row.knownType)}
              options={props.knownTypes.map((value) => ({ value, label: value }))}
              onChange={(knownType) => void props.runKnownAccountAction('account.setKnownType', { wid, knownType, confirm: true }, 'known type')}
            />
          </dd>
        </div>
        <div className="resource-list-field">
          <dt>Access Plane</dt>
          <dd>
            <Select
              className="full-width"
              disabled={!wid || !props.accessPlanes.length}
              value={stringValue(props.row.accessPlane, 'none')}
              options={props.accessPlanes.map((value) => ({ value, label: value }))}
              onChange={(accessPlane) => void props.runKnownAccountAction('account.setAccessPlane', { wid, accessPlane, confirm: true }, 'access plane')}
            />
          </dd>
        </div>
      </dl>
      <div className="known-account-scopes">
        <Typography.Text type="secondary">Scopes & Roles</Typography.Text>
        {scopes.length ? (
          <Space direction="vertical" size={8} className="full-width">
            {scopes.map((scope, index) => (
              <Space key={`${stringValue(scope.scopeId, String(index))}:${stringValue(scope.roleName)}`} wrap className="known-account-scope-row">
                <span className="known-account-scope-label">
                  <Typography.Text>{stringValue(scope.scopeName ?? scope.scopeId, 'Scope')}</Typography.Text>
                  {scope.scopeName && scope.scopeId ? <Typography.Text type="secondary">{stringValue(scope.scopeId)}</Typography.Text> : null}
                </span>
                <Select
                  disabled={!wid || !props.roles.length}
                  value={stringValue(scope.roleName, 'none')}
                  className="known-account-role-select"
                  options={[{ value: 'none', label: 'none' }, ...props.roles.map((role) => ({ value: role, label: role }))]}
                  onChange={(roleName) => void props.runKnownAccountAction('account.setScopedRole', { wid, scopeId: stringValue(scope.scopeId), roleName, confirm: true }, 'scoped role')}
                />
              </Space>
            ))}
          </Space>
        ) : <Typography.Text type="secondary">None</Typography.Text>}
      </div>
    </article>
  );
}

function PermissionToolsPanel(props: { roles: string[]; runAction: ReturnType<typeof useOperatorActionRunner>['runAction'] }): ReactElement {
  const [roleForm] = Form.useForm();
  const [overrideForm] = Form.useForm();
  const [inspectForm] = Form.useForm();
  const roleOptions = props.roles.map((role) => ({ value: role, label: role }));

  const runRole = async (actionId: 'permission.grant' | 'permission.revoke') => {
    const values = await roleForm.validateFields();
    await props.runAction({ actionId, body: compactBody(values), confirm: true, confirmTitle: actionId === 'permission.grant' ? 'Grant role' : 'Revoke role', confirmContent: `${actionId === 'permission.grant' ? 'Grant' : 'Revoke'} ${values.roleName} for ${values.targetWid}?`, successMessage: 'Permission role action completed.' });
  };
  const runOverride = async (actionId: 'permission.allow' | 'permission.deny' | 'permission.clearOverride') => {
    const values = await overrideForm.validateFields();
    await props.runAction({ actionId, body: compactBody(values), confirm: true, confirmTitle: actionId.replace('permission.', ''), confirmContent: `Apply ${values.action} override for ${values.targetWid}?`, successMessage: 'Permission override action completed.' });
  };
  const runInspect = async (actionId: 'permission.effective' | 'permission.whoCan' | 'permission.why' | 'permission.simulate') => {
    const values = compactBody(await inspectForm.validateFields());
    const body = actionId === 'permission.effective'
      ? compactBody({ targetWid: values.targetWid, scopeId: values.scopeId })
      : actionId === 'permission.whoCan'
        ? compactBody({ action: values.action, scopeId: values.scopeId })
        : values;
    await props.runAction({ actionId, body, successMessage: 'Permission lookup completed.' });
  };

  return (
    <div className="page-grid three-column">
      <Card title="Roles">
        <Form layout="vertical" form={roleForm} initialValues={{ roleName: props.roles[0] ?? '' }}>
          <Form.Item name="targetWid" label="Target WID" rules={[{ required: true }]}><Input placeholder="351...@c.us" /></Form.Item>
          <Form.Item name="roleName" label="Role" rules={[{ required: true }]}><Select showSearch options={roleOptions} /></Form.Item>
          <Form.Item name="scopeId" label="Scope ID"><Input placeholder="optional" /></Form.Item>
          <Space wrap><Button type="primary" onClick={() => void runRole('permission.grant')}>Grant role</Button><Button danger onClick={() => void runRole('permission.revoke')}>Revoke role</Button></Space>
        </Form>
      </Card>
      <Card title="Overrides">
        <Form layout="vertical" form={overrideForm}>
          <Form.Item name="targetWid" label="Target WID" rules={[{ required: true }]}><Input /></Form.Item>
          <Form.Item name="action" label="Permission" rules={[{ required: true }]}><Input placeholder="plugin.configure" /></Form.Item>
          <Form.Item name="scopeId" label="Scope ID"><Input placeholder="optional" /></Form.Item>
          <Form.Item name="reason" label="Reason"><Input placeholder="optional" /></Form.Item>
          <Space wrap><Button type="primary" onClick={() => void runOverride('permission.allow')}>Allow</Button><Button danger onClick={() => void runOverride('permission.deny')}>Deny</Button><Button onClick={() => void runOverride('permission.clearOverride')}>Clear</Button></Space>
        </Form>
      </Card>
      <Card title="Inspect">
        <Form layout="vertical" form={inspectForm}>
          <Form.Item name="actorWid" label="Actor WID"><Input /></Form.Item>
          <Form.Item name="targetWid" label="Target WID"><Input /></Form.Item>
          <Form.Item name="action" label="Permission"><Input /></Form.Item>
          <Form.Item name="scopeId" label="Scope ID"><Input /></Form.Item>
          <Space wrap><Button onClick={() => void runInspect('permission.effective')}>Effective</Button><Button onClick={() => void runInspect('permission.whoCan')}>Who can</Button><Button onClick={() => void runInspect('permission.why')}>Why</Button><Button onClick={() => void runInspect('permission.simulate')}>Simulate</Button></Space>
        </Form>
      </Card>
    </div>
  );
}

function InventoryTabs(props: { data: Record<string, unknown>; inventory: JsonRecord }): ReactElement {
  return (
    <Tabs items={[
      { key: 'roles', label: 'Roles', children: <Card><ResourceList rows={asArray(props.data.roles)} /></Card> },
      { key: 'assignments', label: 'Assignments', children: <Card><ResourceList rows={asArray(props.data.assignments)} /></Card> },
      { key: 'overrides', label: 'Overrides', children: <Card><ResourceList rows={asArray(props.data.overrides)} /></Card> },
      { key: 'accounts', label: 'Known Accounts', children: <Card><ResourceList rows={asArray(props.inventory.rows)} /></Card> }
    ]} />
  );
}

function roleNames(data: Record<string, unknown>, inventory: JsonRecord): string[] {
  return uniqueStrings([...asArray(inventory.roles).map(String), ...asArray(data.roles).map((role) => stringValue(asRecord(role).name)).filter(Boolean)]);
}

function compactBody(input: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(input).filter(([, value]) => value !== undefined && value !== null && String(value).trim() !== ''));
}

function accountWid(account: JsonRecord): string {
  return stringValue(account.wid || account.lid || account.targetWid || account.principalWid);
}

function accountIdentityId(account: JsonRecord): string {
  return stringValue(account.identityId || account.principalIdentityId);
}

function accountReference(account: JsonRecord): string {
  return [account.wid, account.lid].filter(Boolean).map(String).join(' / ');
}

function accountMatchesFilter(account: JsonRecord, filter: string): boolean {
  const query = filter.trim().toLowerCase();
  if (!query) return true;
  return [accountDisplayLabel(account), account.displayName, account.phoneNumber, account.wid, account.lid, account.knownType, account.accessPlane].filter(Boolean).some((value) => String(value).toLowerCase().includes(query));
}

function accountDisplayLabel(account: JsonRecord): string {
  const displayName = readableDisplayNameForRecord(account);
  if (displayName) {
    return displayName;
  }
  return phoneLabel(account.phoneNumber) ?? groupLabelFromWid(accountWid(account)) ?? displayNameForRecord(account, 'Unknown account');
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
  return `WhatsApp group ${user.slice(-6)}`;
}

function isSubownerTargetWid(wid: string): boolean {
  const server = wid.split('@', 2)[1];
  return server === 'c.us' || server === 'lid';
}

function stringList(value: unknown): string[] {
  return asArray(value).map(String).filter(Boolean);
}

function uniqueStrings(values: string[]): string[] {
  return [...new Set(values.filter(Boolean))];
}
