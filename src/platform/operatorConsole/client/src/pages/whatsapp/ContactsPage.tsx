import { useState } from 'react';
import { Alert, App, Button, Select, Space, Typography } from 'antd';
import { useOptionalPageData } from '../../app/hooks';
import { api, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { FactList, Section, SettingRow, StatusLabel } from '../../components/modern';
import { ProviderOperationsPanel } from './ProviderOperationsPanel';

const PLANE_LABELS: Record<string, string> = { group_member: 'Group member', group_admin: 'Group administrator', bot_admin: 'Bot administrator' };

/** Contact management stays with the selected conversation: one page of sections, like the group panel. */
export function ContactSettingsPanel(props: { runtimeBindingId: string; chatId: string; label: string; contact?: Record<string, unknown> | undefined; refreshKey: number; onAuthLost: () => void }) {
  const { modal } = App.useApp();
  const [plane, setPlane] = useState('group_member');
  const [showActions, setShowActions] = useState(false);
  const detail = useOptionalPageData<{ sources: string[]; accessPlanes: string[]; phoneNumber?: string; scopesAndRoles: unknown[] }>(withQueryParams('/api/v1/whatsapp/contact-access', { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId }), props.refreshKey, props.onAuthLost);
  const changeAccess = (grant: boolean) => modal.confirm({
    title: grant ? `Give ${props.label} access?` : `Remove ${props.label}'s manual access?`,
    content: `${PLANE_LABELS[plane] ?? plane}. Access from ownership, roles and group membership is not changed.`,
    onOk: async () => { await api('/api/v1/whatsapp/contact-access', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, plane, grant, confirm: true } }); detail.reload(); }
  });
  const planes = asArray(detail.data?.accessPlanes).map(String);
  const roles = asArray(detail.data?.scopesAndRoles).map(asRecord);
  const phone = stringValue(detail.data?.phoneNumber, stringValue(props.contact?.phoneNumber));
  return <div className="contact-settings">
    <Section>
      <FactList facts={[
        { label: 'Name', value: props.label },
        { label: 'Phone', value: phone ? (phone.startsWith('+') ? phone : `+${phone}`) : 'Unknown' },
        { label: 'In the bot’s contacts', value: props.contact?.botContact ? 'Yes' : 'No' },
        { label: 'WhatsApp ID', value: null, copy: props.chatId, technical: true }
      ]} />
    </Section>
    <Section title="Bot access" description="What this person may ask the bot to do. Most access comes from ownership, roles and group membership.">
      {detail.error ? <Alert type="error" showIcon message={detail.error} /> : null}
      <Space wrap size={6}>{planes.length ? planes.map(value => <StatusLabel key={value} tone="ok">{PLANE_LABELS[value] ?? value.replaceAll('_', ' ')}</StatusLabel>) : <StatusLabel tone="neutral">No special access</StatusLabel>}</Space>
      {detail.data?.sources?.length ? <ul className="contact-access-sources">{detail.data.sources.map(source => <li key={source}>{source}</li>)}</ul> : null}
      {roles.length ? <div className="m-list">{roles.map(role => <div className="m-row" key={stringValue(role.scopeId)}><span className="m-row-main"><span className="m-row-copy"><span className="m-row-heading"><strong>{stringValue(role.scopeName, 'Shared setting')}</strong></span><span className="m-row-subtitle">{stringValue(role.roleName, 'Access from group membership')}</span></span></span></div>)}</div> : null}
      <div className="m-setting-rows">
        <SettingRow label="Manual access" help="Give or take access by hand, on top of what is worked out automatically.">
          <Select aria-label="Manual bot access" value={plane} onChange={setPlane} options={Object.entries(PLANE_LABELS).map(([value, label]) => ({ value, label }))} />
          <Button onClick={() => changeAccess(true)}>Give</Button><Button danger onClick={() => changeAccess(false)}>Remove</Button>
        </SettingRow>
      </div>
    </Section>
    <Section title="WhatsApp actions" description="Block, report or run other WhatsApp actions for this contact."
      actions={showActions ? undefined : <Button size="small" onClick={() => setShowActions(true)}>Show</Button>}>
      {showActions ? <ProviderOperationsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} target="contact" /> : <Typography.Text type="secondary">Actions load when you open them.</Typography.Text>}
    </Section>
  </div>;
}
