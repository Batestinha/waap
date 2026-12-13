import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Radio, Checkbox, Slider, Space, Typography } from '@m3/ui';
import { Layers, Pencil, ShieldAlert, Users } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { EntityRow, FactList, RowIcon, Section, StatusLabel, formatWhen, type Tone } from '../../components/modern';
import {
  APP_SHARING_NAMES, appIdentityText, appName, businessShareText, identitiesText, nextPlacementText, PRIMARY_DEVICE_API, SEPARATE_IDENTITIES_NAMES,
  type AccountPlacementView, type AppSharing, type CapacityUserView, type PlacementView, type PrimaryDeviceApp, type SeparateIdentities
} from './primaryDeviceModel';
import { ExitsSection } from './ExitsSection';

/** The sharing scale, from never sharing an app to packing two accounts in each. */
const SHARING_STEPS: AppSharing[] = ['never', 'when-full', 'always'];
const SHARING_HELP = 'Each WhatsApp app holds up to two accounts. Accounts in one app share its identity on the device (its device model and network) and its crashes, updates and logouts. Never share apps: each account has an app of its own, for about 0.14 GB more memory per account and half the accounts per Android user. Share when out of room: an app of its own while one is free, then shared. Share apps: two per app, on the fewest Android users. An account may set its own on its Primary device panel, and one that never shares keeps every other account out of its app. Accounts already on the device stay where they are.';
const IDENTITY_STEPS: SeparateIdentities[] = ['never', 'until-full', 'always'];
const IDENTITY_HELP: Record<SeparateIdentities, string> = {
  never: 'New managed primaries use the device’s default route. An external primary can declare the host address. App sharing follows the setting below.',
  'until-full': 'Give a new managed primary its own app and identity while an empty app and a free exit are available. At capacity, use the device’s default route in a dedicated app, then share an app if allowed. An external primary can declare the host address or a free exit.',
  always: 'Require a dedicated app and identity for a new managed primary. With VPN exits enabled, the connection waits for a free exit. An external primary must declare a dedicated exit.'
};
const SHARE_HELP = 'The share of the device\'s accounts in WhatsApp Business; the rest go to WhatsApp. At 0 % or 100 % new connections use that app only. In between, each goes to the app that keeps the device\'s mix closest to the share, or to the other app when that one is full. An account may name its own app on its Primary device panel. Accounts already on the device stay where they are; Move changes their app.';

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
      description="A new connection goes to the app the share below picks, on the first Android user with room: the owner, then its work profile, its clone profile, then running secondary users. Critical accounts go only to users that start with Android."
      actions={<Button icon={<Pencil size={15} />} onClick={() => setEditing(true)}>Edit</Button>}>
      <FactList facts={[
        { label: 'WhatsApp and WhatsApp Business', value: `${businessShareText(placement.businessShare)} · the device holds ${placement.mix.whatsapp} in WhatsApp and ${placement.mix.business} in WhatsApp Business now` },
        { label: 'Separate identities', value: identitiesText(placement.identities) },
        { label: 'App sharing', value: placement.identities.separateIdentities === 'never'
          ? APP_SHARING_NAMES[placement.appSharing]
          : `Separate identities decide: ${placement.identities.separateIdentities === 'always' ? 'never shared' : 'shared only when out of room'}` },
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
    {placement.exits ? <ExitsSection exits={placement.exits} reload={props.reload} /> : null}
    {editing ? <PolicyModal placement={placement} onClose={(saved) => { setEditing(false); if (saved) props.reload(); }} /> : null}
  </>;
}

function CapacityRow(props: { user: CapacityUserView }): ReactElement {
  const { user } = props;
  const free = user.apps.reduce((sum, app) => sum + app.free, 0);
  const tone: Tone = !user.running ? 'neutral' : free ? 'ok' : 'warning';
  const refusals = user.apps.filter((app) => app.refusal).map((app) => app.refusal);
  const holders = user.apps.filter((app) => app.accounts?.length).map((app) => app.accounts!.length > 1
    ? `${app.name}: ${app.accounts!.join(' and ')} share it, and its identity`
    : `${app.name}: ${app.accounts![0]}`);
  const identities = user.apps.filter((app) => app.identity).map((app) => `${app.name}: ${appIdentityText(app.identity!)}`);
  return <EntityRow
    leading={<RowIcon tone={tone}><Users size={16} /></RowIcon>}
    title={user.label}
    subtitle={<div className="primary-device-capacity">
      <span>{[user.running ? 'Running' : 'Stopped', startsText(user)].join(' · ')}</span>
      <span>{user.apps.map((app) => app.installed === false ? `${app.name} not installed` : `${app.name} ${app.used} of ${app.limit}`).join(' · ') || 'No WhatsApp app'}</span>
      {holders.length ? <span>{holders.join(' · ')}</span> : null}
      {identities.length ? <span>{identities.join(' · ')}</span> : null}
      {refusals.length ? <span className="primary-device-capacity-refusal">{refusals.join(' ')}</span> : null}
    </div>}
    meta={<StatusLabel tone={tone}>{!user.running ? 'Stopped' : free ? `Room for ${free}` : 'Full'}</StatusLabel>}
  />;
}

export function accountPlacementText(placement: { app?: PrimaryDeviceApp | undefined; otherApp?: boolean | undefined; critical?: string | undefined; appSharing?: AppSharing | undefined }): string {
  return [
    placement.app ? appName(placement.app) : 'The policy\'s share',
    placement.otherApp ? 'or the other app when it is full' : null,
    placement.appSharing ? APP_SHARING_NAMES[placement.appSharing] : null,
    placement.critical ? `Critical: ${placement.critical}` : null
  ].filter(Boolean).join(' · ');
}

interface PolicyForm {
  businessShare: number;
  separateIdentities: SeparateIdentities;
  /** The step on the sharing scale: an index into SHARING_STEPS. */
  sharingStep: number;
}

function PolicyModal(props: { placement: PlacementView; onClose: (saved: boolean) => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<PolicyForm>();
  const [saving, setSaving] = useState(false);
  const businessShare = Form.useWatch('businessShare', form);
  const identities = Form.useWatch('separateIdentities', form) ?? props.placement.identities.separateIdentities;
  const save = async (values: PolicyForm) => {
    setSaving(true);
    try {
      await api(`${PRIMARY_DEVICE_API}/placement`, { method: 'PUT', bodyJson: {
        businessShare: values.businessShare, appSharing: SHARING_STEPS[values.sharingStep] ?? 'always', separateIdentities: values.separateIdentities,
        revision: props.placement.revision
      } });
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
      initialValues={{ businessShare: props.placement.businessShare, sharingStep: Math.max(0, SHARING_STEPS.indexOf(props.placement.appSharing)),
        separateIdentities: props.placement.identities.separateIdentities }}>
      <Form.Item name="separateIdentities" label="Separate identities"
        extra={`${IDENTITY_HELP[identities]} With linked-device routing enabled, Whatsmeow and the linked browser use the primary’s route. They use no additional exits.`}>
        <Radio.Group aria-label="Separate identities">
          <Space direction="vertical">
            {IDENTITY_STEPS.map((step) => <Radio key={step} value={step}>{SEPARATE_IDENTITIES_NAMES[step]}</Radio>)}
          </Space>
        </Radio.Group>
      </Form.Item>
      {identities !== 'never' && !props.placement.identities.reported ? <Alert type="warning" showIcon className="primary-device-identity-alert"
        message="The host does not report identities"
        description={props.placement.identities.channel
          ? 'silver-rabbit-net has not reported in the last two minutes, so no account gets an identity of its own until it does.'
          : 'The console cannot reach the host\'s identity files, so this choice is kept but not applied.'} /> : null}
      <Form.Item name="businessShare" label={`WhatsApp and WhatsApp Business: ${businessShareText(businessShare ?? props.placement.businessShare)}`} extra={SHARE_HELP}>
        <Slider min={0} max={100} step={5} marks={{ 0: 'WhatsApp', 50: 'Half each', 100: 'Business' }}
          tooltip={{ formatter: (value) => `${value ?? 0} % WhatsApp Business` }} aria-label="Share of accounts in WhatsApp Business" />
      </Form.Item>
      <Form.Item name="sharingStep" label="App sharing"
        extra={identities === 'never' ? SHARING_HELP : 'Separate identities decide while they are on: accounts in one app would share its identity. This setting applies again with Never use separate identities.'}>
        <Slider min={0} max={SHARING_STEPS.length - 1} step={null} included={false} disabled={identities !== 'never'}
          marks={Object.fromEntries(SHARING_STEPS.map((step, index) => [index, APP_SHARING_NAMES[step]]))}
          tooltip={{ formatter: (value) => APP_SHARING_NAMES[SHARING_STEPS[value ?? 0] ?? 'always'] }} aria-label="App sharing" />
      </Form.Item>
    </Form>
  </Modal>;
}

interface AccountForm {
  app: PrimaryDeviceApp | 'policy';
  otherApp: boolean;
  appSharing: AppSharing | 'policy';
  critical: boolean;
  dependsOn: string;
}

/** One account's own placement on its Primary device panel: its app, the other app when full, app sharing, and whether it is critical. */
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
      { label: 'App for its registrations', value: placement.effectiveApp
        ? `${appName(placement.effectiveApp)}${placement.app ? '' : ' (the policy\'s)'}`
        : `By the policy's share: ${businessShareText(placement.businessShare)}` },
      { label: 'When that app is full', value: placement.otherApp ? 'It goes to the other app' : 'It waits for a free place' },
      { label: 'App sharing', value: `${APP_SHARING_NAMES[placement.effectiveSharing]}${placement.separateIdentities !== 'never'
        ? ' (separate identities decide)' : placement.appSharing ? '' : ' (the policy\'s)'}` }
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
          appSharing: values.appSharing === 'policy' ? null : values.appSharing,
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
      initialValues={{ app: props.placement.app ?? 'policy', otherApp: Boolean(props.placement.otherApp), appSharing: props.placement.appSharing ?? 'policy',
        critical: Boolean(props.placement.critical), dependsOn: props.placement.critical ?? '' }}>
      <Form.Item name="app" label="App for its registrations"
        extra="Used when the primary device registers this account again. To change the app it is in now, use Move.">
        <Radio.Group className="stacked-choices" options={[
          { value: 'policy', label: `The policy's share (${businessShareText(props.placement.businessShare)})` },
          { value: 'business', label: 'WhatsApp Business' },
          { value: 'whatsapp', label: 'WhatsApp' }
        ]} />
      </Form.Item>
      <Form.Item name="otherApp" label="When that app is full, use the other app" valuePropName="checked">
        <Checkbox />
      </Form.Item>
      <Form.Item name="appSharing" label="App sharing"
        extra={`Accounts in one app share its identity on the device (its device model and network). Never share keeps this account in an app of its own and every other account out of it. It applies where the account goes next; to change the app it is in now, use Move.${props.placement.separateIdentities === 'always'
          ? ' With Always use separate identities no account shares an app, whatever is chosen here.'
          : props.placement.separateIdentities === 'until-full' ? ' With separate identities until the pools run out, an account shares only when out of room, or never.' : ''}`}>
        <Radio.Group className="stacked-choices" options={[
          { value: 'policy', label: `The policy's (${APP_SHARING_NAMES[props.placement.policySharing]})` },
          { value: 'never', label: 'Never shares its app' },
          { value: 'when-full', label: 'Shares only when out of room' },
          { value: 'always', label: 'Shares its app' }
        ]} />
      </Form.Item>
      <Form.Item name="critical" label="Critical: other systems depend on this account" valuePropName="checked"
        extra="A critical account goes only to Android users that start with Android, and moving it asks for a confirmation that names what depends on it.">
        <Checkbox />
      </Form.Item>
      {critical ? <Form.Item name="dependsOn" label="What depends on it"
        rules={[{ required: true, whitespace: true, message: 'Say what depends on this account.' }, { max: 200 }]}>
        <Input maxLength={200} placeholder="e.g. Sign-in codes for the member site" />
      </Form.Item> : null}
    </Form>
  </Modal>;
}
