import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Radio, Select, Switch, Typography } from 'antd';
import { Layers, Pencil, ShieldAlert, Users } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { EntityRow, FactList, RowIcon, Section, StatusLabel, formatWhen, type Tone } from '../../components/modern';
import {
  appName, nextPlacementText, PRIMARY_DEVICE_API,
  type AccountPlacementView, type CapacityUserView, type PlacementView, type PrimaryDeviceApp
} from './primaryDeviceModel';

const ACCOUNTS_PER_APP: Record<1 | 2, string> = {
  2: 'Two (density)',
  1: 'One (isolation)'
};

function startsText(user: CapacityUserView): string {
  if (user.startsWithAndroid === true) return 'Starts with Android';
  if (user.startsWithAndroid === false) return 'Started by the service';
  return 'Not known whether it starts with Android';
}

/**
 * Where new accounts go (docs/primary-device-pool.md): the app new connections use, how many accounts each app
 * holds, what each Android user holds and can still take, and the accounts with their own placement.
 */
export function PlacementSection(props: { placement: PlacementView; reload: () => void }): ReactElement {
  const { placement } = props;
  const [editing, setEditing] = useState(false);
  return <>
    <Section title="Where new accounts go"
      description="A new connection goes to the app below, on the first Android user with room: the owner, then its work profile, its clone profile, then running secondary users. Critical accounts go only to users that start with Android."
      actions={<Button icon={<Pencil size={15} />} onClick={() => setEditing(true)}>Edit</Button>}>
      <FactList facts={[
        { label: 'App for new connections', value: appName(placement.appPreference) },
        { label: 'Accounts per app', value: ACCOUNTS_PER_APP[placement.accountsPerApp] },
        { label: 'The next account goes to', value: nextPlacementText(placement.next) },
        { label: 'A critical account goes to', value: nextPlacementText(placement.nextCritical) },
        { label: 'Last changed', value: placement.updatedAt ? formatWhen(placement.updatedAt) : 'Never: the defaults apply' },
        { label: 'Policy revision', value: String(placement.revision), technical: true }
      ]} />
      {placement.accounts.length ? <div className="primary-device-placement-accounts">
        <Typography.Text strong>Accounts with their own placement</Typography.Text>
        <div className="m-list">
          {placement.accounts.map((account) => <EntityRow key={account.whatsAppAccountId}
            leading={<RowIcon tone={account.critical ? 'warning' : 'neutral'}>{account.critical ? <ShieldAlert size={16} /> : <Layers size={16} />}</RowIcon>}
            title={account.displayName}
            subtitle={accountPlacementText(account)} />)}
        </div>
      </div> : null}
    </Section>
    <Section title="Capacity" description="What each Android user's WhatsApp apps hold, and how many more accounts they can take under the policy.">
      <div className="m-list">
        {placement.users.map((user) => <CapacityRow key={user.id} user={user} />)}
      </div>
    </Section>
    {editing ? <PolicyModal placement={placement} onClose={(saved) => { setEditing(false); if (saved) props.reload(); }} /> : null}
  </>;
}

function CapacityRow(props: { user: CapacityUserView }): ReactElement {
  const { user } = props;
  const free = user.apps.reduce((sum, app) => sum + app.free, 0);
  const tone: Tone = !user.running ? 'neutral' : free ? 'ok' : 'warning';
  const refusals = user.apps.filter((app) => app.refusal).map((app) => app.refusal);
  return <EntityRow
    leading={<RowIcon tone={tone}><Users size={16} /></RowIcon>}
    title={user.label}
    subtitle={<div className="primary-device-capacity">
      <span>{[user.running ? 'Running' : 'Stopped', startsText(user)].join(' · ')}</span>
      <span>{user.apps.map((app) => app.installed === false ? `${app.name} not installed` : `${app.name} ${app.used} of ${app.limit}`).join(' · ') || 'No WhatsApp app'}</span>
      {refusals.length ? <span className="primary-device-capacity-refusal">{refusals.join(' ')}</span> : null}
    </div>}
    meta={<StatusLabel tone={tone}>{!user.running ? 'Stopped' : free ? `Room for ${free}` : 'Full'}</StatusLabel>}
  />;
}

export function accountPlacementText(placement: { app?: PrimaryDeviceApp | undefined; otherApp?: boolean | undefined; critical?: string | undefined }): string {
  return [
    placement.app ? appName(placement.app) : 'The policy\'s app',
    placement.otherApp ? 'or the other app when it is full' : null,
    placement.critical ? `Critical: ${placement.critical}` : null
  ].filter(Boolean).join(' · ');
}

interface PolicyForm {
  appPreference: PrimaryDeviceApp;
  accountsPerApp: 1 | 2;
}

function PolicyModal(props: { placement: PlacementView; onClose: (saved: boolean) => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<PolicyForm>();
  const [saving, setSaving] = useState(false);
  const save = async (values: PolicyForm) => {
    setSaving(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/placement`, { method: 'PUT', bodyJson: { ...values, revision: props.placement.revision } });
      message.success('Placement saved. It applies to the next connection or move.');
      props.onClose(true);
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <Modal open title="Where new accounts go" onCancel={() => props.onClose(false)} destroyOnHidden
    footer={[
      <Button key="cancel" onClick={() => props.onClose(false)}>Cancel</Button>,
      <Button key="save" type="primary" loading={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<PolicyForm> form={form} layout="vertical" onFinish={(values) => void save(values)}
      initialValues={{ appPreference: props.placement.appPreference, accountsPerApp: props.placement.accountsPerApp }}>
      <Form.Item name="appPreference" label="App for new connections"
        extra="An account may name its own app on its Primary device panel. Accounts already on the device stay where they are; Move changes their app.">
        <Radio.Group options={[{ value: 'business', label: 'WhatsApp Business' }, { value: 'whatsapp', label: 'WhatsApp' }]} />
      </Form.Item>
      <Form.Item name="accountsPerApp" label="Accounts per app"
        extra="Two packs more accounts on each Android user. One keeps each account in its own app, so an app's crash, update or logout touches one account, for about 0.14 GB more memory per app. Accounts already on the device stay where they are.">
        <Radio.Group options={[{ value: 2, label: 'Two (density)' }, { value: 1, label: 'One (isolation)' }]} />
      </Form.Item>
    </Form>
  </Modal>;
}

interface AccountForm {
  app: PrimaryDeviceApp | 'policy';
  otherApp: boolean;
  critical: boolean;
  dependsOn: string;
}

/** One account's own placement on its Primary device panel: its app, the other app when full, and whether it is critical. */
export function AccountPlacementBlock(props: { sessionId: string; placement: AccountPlacementView; reload: () => void }): ReactElement {
  const { placement } = props;
  const [editing, setEditing] = useState(false);
  return <div className="primary-device-account-placement">
    <div className="primary-device-account-placement-head">
      <Typography.Text strong>Placement</Typography.Text>
      <Button size="small" icon={<Pencil size={14} />} onClick={() => setEditing(true)}>Edit</Button>
    </div>
    {placement.critical ? <Alert type="warning" showIcon icon={<ShieldAlert size={16} />} message="Critical account"
      description={`${placement.critical}. It goes only to Android users that start with Android, and a move asks for a confirmation.`} /> : null}
    <FactList facts={[
      { label: 'App for its registrations', value: `${appName(placement.effectiveApp)}${placement.app ? '' : ' (the policy\'s)'}` },
      { label: 'When that app is full', value: placement.otherApp ? 'It goes to the other app' : 'It waits for a free place' }
    ]} />
    {editing ? <AccountPlacementModal {...props} onClose={(saved) => { setEditing(false); if (saved) props.reload(); }} /> : null}
  </div>;
}

function AccountPlacementModal(props: { sessionId: string; placement: AccountPlacementView; onClose: (saved: boolean) => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<AccountForm>();
  const [saving, setSaving] = useState(false);
  const critical = Form.useWatch('critical', form);
  const save = async (values: AccountForm) => {
    setSaving(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/accounts/${encodeURIComponent(props.sessionId)}/placement`, {
        method: 'PUT',
        bodyJson: {
          app: values.app === 'policy' ? null : values.app,
          otherApp: values.otherApp,
          critical: values.critical ? values.dependsOn.trim() : null,
          revision: props.placement.revision
        }
      });
      message.success('Placement saved.');
      props.onClose(true);
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <Modal open title="This account's placement" onCancel={() => props.onClose(false)} destroyOnHidden
    footer={[
      <Button key="cancel" onClick={() => props.onClose(false)}>Cancel</Button>,
      <Button key="save" type="primary" loading={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<AccountForm> form={form} layout="vertical" onFinish={(values) => void save(values)}
      initialValues={{ app: props.placement.app ?? 'policy', otherApp: Boolean(props.placement.otherApp), critical: Boolean(props.placement.critical), dependsOn: props.placement.critical ?? '' }}>
      <Form.Item name="app" label="App for its registrations"
        extra="Used when the primary device registers this account again. To change the app it is in now, use Move.">
        <Select options={[
          { value: 'policy', label: 'The policy\'s app' },
          { value: 'business', label: 'WhatsApp Business' },
          { value: 'whatsapp', label: 'WhatsApp' }
        ]} />
      </Form.Item>
      <Form.Item name="otherApp" label="When that app is full, use the other app" valuePropName="checked">
        <Switch />
      </Form.Item>
      <Form.Item name="critical" label="Critical: other systems depend on this account" valuePropName="checked"
        extra="A critical account goes only to Android users that start with Android, and moving it asks for a confirmation that names what depends on it.">
        <Switch />
      </Form.Item>
      {critical ? <Form.Item name="dependsOn" label="What depends on it"
        rules={[{ required: true, whitespace: true, message: 'Say what depends on this account.' }, { max: 200 }]}>
        <Input maxLength={200} placeholder="e.g. Sign-in codes for the member site" />
      </Form.Item> : null}
    </Form>
  </Modal>;
}
