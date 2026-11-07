import { useState } from 'react';
import { Alert, App, Button, Descriptions, List, Select, Space, Tabs, Tag, Typography } from 'antd';
import { useOptionalPageData } from '../../app/hooks';
import { api, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { ProviderOperationsPanel } from './ProviderOperationsPanel';

/** Contact management stays with the selected conversation. */
export function ContactSettingsPanel(props: { runtimeBindingId: string; chatId: string; label: string; contact?: Record<string, unknown> | undefined; refreshKey: number; onAuthLost: () => void }) {
  const { modal } = App.useApp();
  const [plane, setPlane] = useState('group_member');
  const detail = useOptionalPageData<{ sources: string[]; accessPlanes: string[]; phoneNumber?: string; scopesAndRoles: unknown[] }>(withQueryParams('/api/v1/whatsapp/contact-access', { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId }), props.refreshKey, props.onAuthLost);
  const changeAccess = (grant: boolean) => modal.confirm({
    title: grant ? 'Grant manual bot access' : 'Revoke manual bot access',
    content: `${props.label}: ${plane.replaceAll('_', ' ')}. Ownership, scoped roles and access inherited from groups are preserved.`,
    onOk: async () => { await api('/api/v1/whatsapp/contact-access', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, plane, grant, confirm: true } }); detail.reload(); }
  });
  return <Tabs items={[
    { key: 'contact', label: 'Contact details', children: <Space direction="vertical" className="full-width" size="large">
      <Descriptions column={1} items={[
        { key: 'name', label: 'Name', children: props.label },
        { key: 'phone', label: 'Phone', children: stringValue(detail.data?.phoneNumber, stringValue(props.contact?.phoneNumber, '—')) },
        { key: 'id', label: 'WhatsApp ID', children: props.chatId },
        { key: 'saved', label: 'Known to this account', children: props.contact?.botContact ? 'Yes' : 'Not in this account’s contact list' }
      ]}/>
      <ProviderOperationsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} target="contact" />
    </Space> },
    { key: 'access', label: 'Bot access', children: <Space direction="vertical" className="full-width" size="middle">
      <Space wrap>{asArray(detail.data?.accessPlanes).map(value => <Tag key={String(value)}>{String(value).replaceAll('_', ' ')}</Tag>)}</Space>
      {detail.error ? <Alert type="error" message={detail.error}/> : null}
      <List size="small" header="Why this contact has access" dataSource={detail.data?.sources ?? []} renderItem={source => <List.Item>{source}</List.Item>} locale={{ emptyText: 'No recorded grants.' }}/>
      <Typography.Paragraph type="secondary">Effective access includes ownership, subownership, scoped roles and managed-group membership.</Typography.Paragraph>
      <Select aria-label="Manual bot access" value={plane} onChange={setPlane} options={[{ value: 'group_member', label: 'Group member' }, { value: 'group_admin', label: 'Group administrator' }, { value: 'bot_admin', label: 'Bot administrator' }]}/>
      <Space><Button onClick={() => changeAccess(true)}>Grant manual access</Button><Button danger onClick={() => changeAccess(false)}>Revoke manual access</Button></Space>
      {asArray(detail.data?.scopesAndRoles).map(value => { const role = asRecord(value); return <Typography.Text key={stringValue(role.scopeId)}>{stringValue(role.scopeName)} · {stringValue(role.roleName, 'Inherited group access')}</Typography.Text>; })}
    </Space> }
  ]}/>;
}
