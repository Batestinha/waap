import { useState, type ReactElement } from 'react';
import { Alert, App, Button, Input, Space, Table, Typography } from 'antd';
import { errorMessage, runOperatorAction, withQueryParams } from '../api/client';
import { useOptionalPageData } from '../app/hooks';
import { AsyncBoundary } from '../components/AsyncState';
import { asArray, asRecord, stringValue, type JsonRecord } from '../components/value';
import type { OperatorControlBuilderProps } from './operatorControlBuilderRegistry';

export function PluginRoles(props: OperatorControlBuilderProps): ReactElement {
  const { modal } = App.useApp();
  const [search, setSearch] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const scopeId = stringValue(props.context.scopeId);
  const runtimeBindingId = stringValue(props.context.runtimeBindingId);
  const pluginId = stringValue(props.context.pluginId);
  const state = useOptionalPageData<JsonRecord>(scopeId && runtimeBindingId
    ? withQueryParams('/api/v1/permissions', { runtimeBindingId, scopeId, filter: scopeId, rolePluginId: pluginId, locale: stringValue(props.context.communityLocale) || undefined })
    : null, props.refreshKey, props.onAuthLost);
  if (!scopeId || !runtimeBindingId) return <Alert type="info" message="Choose a Bot Profile for a group or community." />;
  return <AsyncBoundary state={state}>{data => {
    const roles = asArray(data.roles).map(asRecord).filter(role => role.ownerPluginId === pluginId);
    const query = search.trim().toLowerCase();
    const rows = asArray(asRecord(data.scopeAccess).rows).map(asRecord).filter(person =>
      (!props.context.memberIdentity || person.identityId === props.context.memberIdentity) &&
      (person.currentManagedGroupMember || roles.some(role => asArray(person.actorRoles).includes(role.name))) &&
      [person.displayName, person.wid, person.lid].some(value => stringValue(value).toLowerCase().includes(query)));
    return <Space direction="vertical" className="full-width">
      {error && <Alert type="error" message={error} />}
      <Input.Search allowClear aria-label="Search people" placeholder="Search people" value={search} onChange={event => setSearch(event.target.value)} />
      <Table rowKey="identityId" size="small" dataSource={rows} pagination={{ pageSize: 12, showSizeChanger: false }}
        locale={{ emptyText: 'No matching people in this Bot Profile.' }}
        columns={[
          { title: 'Person', render: (_, person) => stringValue(person.displayName) || stringValue(person.wid) },
          { title: 'WhatsApp groups', render: (_, person) => <Space direction="vertical" size={0}>
            {asArray(person.memberships).map(asRecord).map(group => <Typography.Text key={stringValue(group.groupId)}>
              {stringValue(group.name)} · {group.admin ? 'Admin' : 'Member'}
            </Typography.Text>)}
          </Space> },
          ...roles.map(role => ({
            title: stringValue(role.label), key: stringValue(role.name), render: (_: unknown, person: JsonRecord) => {
              const assigned = asArray(person.actorRoles).includes(role.name);
              const verb = assigned ? 'Remove' : 'Give';
              const personName = stringValue(person.displayName) || stringValue(person.wid);
              return <Button size="small" disabled={saving || (!assigned && !person.currentManagedGroupMember)} onClick={() => modal.confirm({
                title: `${verb} ${role.label} ${assigned ? 'from' : 'to'} ${personName} in this Bot Profile?`, okText: verb,
                onOk: async () => {
                  setSaving(true);
                  setError('');
                  try {
                    await runOperatorAction(assigned ? 'permission.revoke' : 'permission.grant', {
                      runtimeBindingId, scopeId, targetWid: person.wid, roleName: role.name, confirm: true
                    });
                    state.reload();
                  } catch (reason) { setError(errorMessage(reason)); }
                  finally { setSaving(false); }
                }
              })}>{verb} {stringValue(role.label)}</Button>;
            }
          }))
        ]} />
    </Space>;
  }}</AsyncBoundary>;
}
