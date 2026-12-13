import type { ReactElement } from 'react';
import { useState } from 'react';
import { Alert, App, Button, Form, Input, Modal, Popconfirm, Radio, Select, Space, Typography, Upload } from '@m3/ui';
import { Globe, KeyRound, Pencil, Plus, Trash2, Upload as UploadIcon } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { EntityRow, FactList, RowIcon, Section, StatusLabel, formatWhen, type Tone } from '../../components/modern';
import { identityKeyText, PRIMARY_DEVICE_API, type ExitResult, type ExitsView, type ExitView } from './primaryDeviceModel';

const EXITS_API = `${PRIMARY_DEVICE_API}/exits`;
const NAME_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/;
const WHEN_FULL: Record<'refuse' | 'share', string> = {
  refuse: 'The app does not start until an exit is free',
  share: 'It shares the exit with the fewest identities'
};

function systemText(system: string | null): string {
  if (system === 'host') return 'From the host\'s address';
  if (system === 'block') return 'Blocked';
  return system ? `Through exit ${system}` : 'Not reported';
}

function exitText(exit: ExitView): string {
  return [
    exit.problem ?? (exit.up ? (exit.handshakeAt ? `last handshake ${formatWhen(exit.handshakeAt)}` : 'no handshake yet') : 'not up'),
    exit.system ? 'Android\'s own traffic' : null,
    exit.identities.length ? `used by ${exit.identities.map(identityKeyText).join(', ')}` : 'no identity on it',
    exit.assigned.length ? `assigned to ${exit.assigned.map(identityKeyText).join(', ')}` : null
  ].filter(Boolean).join(' · ');
}

/** Why an exit cannot be removed now, or null. The host checks the same. */
function removeRefusal(exit: ExitView): string | null {
  if (exit.identities.length) return 'An identity leaves through it: give its app a new identity first.';
  if (exit.assigned.length) return 'It is assigned to an app: take the assignment away first.';
  if (exit.system) return 'It carries Android\'s own traffic (set on the host).';
  return null;
}

/** Says what the host answered, and reloads the page. */
function useResult(reload: () => void): (result: ExitResult, done: string) => boolean {
  const { message } = App.useApp();
  return (result, done) => {
    reload();
    if (result.message === null) {
      message.info('Asked. The host takes it at its next pass; this page shows the result.');
      return true;
    }
    if (result.ok) {
      message.success(done);
      return true;
    }
    message.error(result.message);
    return false;
  };
}

/**
 * The exits identities of their own leave through: WireGuard connections from any provider or your own server.
 * Added from a provider's config (sealed for the host here) or with a key the host makes, removed when nothing
 * uses them, and assigned to apps. Android's own traffic and the apps on the host's address are set on the host.
 */
export function ExitsSection(props: { exits: ExitsView; reload: () => void }): ReactElement {
  const { exits } = props;
  const { message } = App.useApp();
  const [adding, setAdding] = useState(false);
  const [editing, setEditing] = useState(false);
  const [removing, setRemoving] = useState<string | null>(null);
  const answered = useResult(props.reload);
  const remove = async (name: string) => {
    setRemoving(name);
    try {
      answered(await api<ExitResult>(`${EXITS_API}/${encodeURIComponent(name)}`, { method: 'DELETE' }), `${name} removed.`);
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setRemoving(null);
    }
  };
  if (!exits.reported) {
    return <Section title="Exits">
      <Alert type="info" showIcon message="The host does not report exits"
        description="silver-rabbit-net reports its exits here once it has the console's folder (console = … in silver-rabbit-net.toml). Until then exits are set up on the host." />
    </Section>;
  }
  return <>
    <Section title="Exits"
      description="An identity of its own leaves through an exit: a WireGuard connection from any provider or your own server. Add one with a provider's WireGuard config, or have the host make the key and register it with the provider first."
      actions={<Space>
        <Button icon={<Pencil size={15} />} onClick={() => setEditing(true)}>Edit</Button>
        <Button type="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)}>Add exit</Button>
      </Space>}>
      <FactList facts={[
        { label: 'Host allocation fallback', value: exits.whenFull ? WHEN_FULL[exits.whenFull] : 'Not reported' },
        { label: 'Assigned exits', value: Object.entries(exits.assign).map(([key, name]) => `${identityKeyText(key)}: ${name}`).join(' · ') || 'None: each identity gets a free exit' },
        { label: 'Android\'s own traffic', value: `${systemText(exits.system)} (set on the host)` },
        { label: 'On the host\'s address', value: `${exits.direct.map(identityKeyText).join(', ') || 'None'} (set on the host)` }
      ]} />
      <div className="m-list">
        {exits.exits.map((exit) => {
          const tone: Tone = exit.problem ? 'critical' : exit.up ? 'ok' : 'warning';
          const refusal = removeRefusal(exit);
          return <EntityRow key={exit.name}
            leading={<RowIcon tone={tone}><Globe size={16} /></RowIcon>}
            title={exit.name}
            subtitle={exitText(exit)}
            meta={<StatusLabel tone={tone}>{exit.problem ? 'Problem' : exit.up ? 'Up' : 'Down'}</StatusLabel>}
            trailing={<Popconfirm title={`Remove ${exit.name}?`} description="Its WireGuard link goes down; the host keeps its config aside." okText="Remove"
              okButtonProps={{ danger: true }} disabled={Boolean(refusal)} onConfirm={() => remove(exit.name)}>
              <Button size="small" danger icon={<Trash2 size={14} />} disabled={Boolean(refusal)} title={refusal ?? undefined}
                loading={removing === exit.name} aria-label={`Remove ${exit.name}`}>Remove</Button>
            </Popconfirm>} />;
        })}
        {!exits.exits.length ? <Typography.Text type="secondary">No exits yet.</Typography.Text> : null}
      </div>
      {exits.keys.length ? <div className="primary-device-exit-keys">
        <Typography.Text strong>Keys the host made, not used yet</Typography.Text>
        {exits.keys.map((key) => <div key={key.name} className="primary-device-exit-key">
          <KeyRound size={14} />
          <span>{key.name}: register this public key with the provider, then add the exit with its config (without PrivateKey)</span>
          <Typography.Text code copyable>{key.publicKey}</Typography.Text>
        </div>)}
      </div> : null}
      {exits.recent.length ? <div className="primary-device-exit-recent">
        <Typography.Text strong>Recent answers from the host</Typography.Text>
        {exits.recent.map((result) => <Typography.Text key={result.id} {...(result.ok ? {} : { type: 'danger' as const })}>
          {formatWhen(result.at)}: {result.message}
        </Typography.Text>)}
      </div> : null}
    </Section>
    {adding ? <AddExitModal exits={exits} onClose={() => setAdding(false)} answered={answered} /> : null}
    {editing ? <ExitSettingsModal exits={exits} onClose={() => setEditing(false)} answered={answered} /> : null}
  </>;
}

interface AddForm {
  name: string;
  key: 'config' | 'host';
  config: string;
}

function AddExitModal(props: { exits: ExitsView; onClose: () => void; answered: (result: ExitResult, done: string) => boolean }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<AddForm>();
  const [saving, setSaving] = useState(false);
  const [making, setMaking] = useState(false);
  const [keys, setKeys] = useState(props.exits.keys);
  const name = (Form.useWatch('name', form) ?? '').trim();
  const keySource = Form.useWatch('key', form) ?? 'config';
  const madeKey = keys.find((key) => key.name === name);
  const makeKey = async () => {
    setMaking(true);
    try {
      const result = await api<ExitResult>(`${EXITS_API}/keys`, { method: 'POST', bodyJson: { name } });
      setKeys(result.exits.keys);
      if (result.message === null) message.info('Asked. The host makes the key at its next pass; open this again to see it.');
      else if (!result.ok) message.error(result.message);
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setMaking(false);
    }
  };
  const save = async (values: AddForm) => {
    setSaving(true);
    try {
      const result = await api<ExitResult>(EXITS_API, { method: 'POST', bodyJson: { name: values.name.trim(), config: values.config } });
      if (props.answered(result, `${values.name.trim()} added. It comes up within a pass.`)) props.onClose();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <Modal open title="Add an exit" onCancel={props.onClose} destroyOnHidden width={640}
    footer={[
      <Button key="cancel" onClick={props.onClose}>Cancel</Button>,
      <Button key="save" type="primary" loading={saving} disabled={!props.exits.canSeal || (keySource === 'host' && !madeKey)} onClick={() => form.submit()}>Add exit</Button>
    ]}>
    {!props.exits.canSeal ? <Alert type="warning" showIcon className="primary-device-identity-alert" message="The host cannot open sealed configs"
      description="It needs python3-cryptography. No config is sent until it can." /> : null}
    <Form<AddForm> form={form} layout="vertical" initialValues={{ name: '', key: 'config', config: '' }} onFinish={(values) => void save(values)}>
      <Form.Item name="name" label="Name" extra="Letters, digits, dots, dashes and underscores, such as the provider's server name."
        rules={[{ required: true, message: 'Give the exit a name.' }, { pattern: NAME_PATTERN, message: 'Letters, digits, ".", "_" and "-", starting with a letter or digit, 64 at most.' },
          { validator: async (_rule, value: string) => { if (props.exits.exits.some((exit) => exit.name === (value ?? '').trim())) throw new Error('An exit has this name already.'); } }]}>
        <Input maxLength={64} autoComplete="off" />
      </Form.Item>
      <Form.Item name="key" label="Its private key">
        <Radio.Group>
          <Space direction="vertical">
            <Radio value="config">In the provider's config (it is sealed for the host before it is stored; only the host opens it)</Radio>
            <Radio value="host">The host makes it (no private key passes through the console): for providers and servers that take your own public key</Radio>
          </Space>
        </Radio.Group>
      </Form.Item>
      {keySource === 'host' ? <div className="primary-device-exit-make">
        {madeKey
          ? <Alert type="success" showIcon message="Register this public key with the provider, then paste the config it gives you (without PrivateKey)"
            description={<Typography.Text code copyable>{madeKey.publicKey}</Typography.Text>} />
          : <Button icon={<KeyRound size={15} />} loading={making} disabled={!NAME_PATTERN.test(name)} onClick={() => void makeKey()}>Make the key</Button>}
      </div> : null}
      <Form.Item name="config" label="The WireGuard config" extra="A wg-quick config: [Interface] with Address and DNS, [Peer] with PublicKey, AllowedIPs = 0.0.0.0/0 and Endpoint. Drop the .conf file or paste it."
        rules={[{ required: true, message: 'Add the config.' }, { max: 16384, message: 'A config is 16 KiB at most.' }]}>
        <Input.TextArea rows={8} spellCheck={false} autoComplete="off" className="primary-device-exit-config" placeholder={'[Interface]\nAddress = …\nDNS = …\n\n[Peer]\nPublicKey = …\nAllowedIPs = 0.0.0.0/0\nEndpoint = …'} />
      </Form.Item>
      <Upload.Dragger accept=".conf,text/plain" maxCount={1} showUploadList={false}
        beforeUpload={(file) => {
          void file.text().then((text) => form.setFieldsValue({ config: text, ...(form.getFieldValue('name') ? {} : { name: file.name.replace(/\.conf$/i, '').slice(0, 64) }) }));
          return false;
        }}>
        <p className="m-0 flex justify-center text-primary"><UploadIcon size={22} /></p>
        <p className="m-0 mt-2 text-body-md">Drop a .conf file here, or click to choose one</p>
      </Upload.Dragger>
    </Form>
  </Modal>;
}

interface SettingsForm {
  whenFull: 'refuse' | 'share';
  assign: Record<string, string>;
}

function ExitSettingsModal(props: { exits: ExitsView; onClose: () => void; answered: (result: ExitResult, done: string) => boolean }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<SettingsForm>();
  const [saving, setSaving] = useState(false);
  const any = '';
  const save = async (values: SettingsForm) => {
    setSaving(true);
    try {
      const assign = Object.fromEntries(Object.entries(values.assign ?? {}).filter(([, name]) => name));
      const result = await api<ExitResult>(`${EXITS_API}/settings`, { method: 'PUT', bodyJson: { whenFull: values.whenFull, assign } });
      if (props.answered(result, 'Exit settings saved. An assigned exit applies at the app\'s next start.')) props.onClose();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  const names = props.exits.exits.filter((exit) => !exit.system).map((exit) => exit.name);
  return <Modal open title="Exit settings" onCancel={props.onClose} destroyOnHidden
    footer={[
      <Button key="cancel" onClick={props.onClose}>Cancel</Button>,
      <Button key="save" type="primary" loading={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<SettingsForm> form={form} layout="vertical" onFinish={(values) => void save(values)}
      initialValues={{ whenFull: props.exits.whenFull ?? 'refuse', assign: Object.fromEntries(props.exits.apps.map((key) => [key, props.exits.assign[key] ?? any])) }}>
      <Form.Item name="whenFull" label="Host allocation fallback"
        extra="The Separate identities setting governs account placement. New dedicated accounts use free exits from this pool.">
        <Radio.Group>
          <Space direction="vertical">
            <Radio value="refuse">Waits: its app does not start until an exit is free</Radio>
            <Radio value="share">Shares the exit with the fewest identities</Radio>
          </Space>
        </Radio.Group>
      </Form.Item>
      <Typography.Text strong>Assigned exits</Typography.Text>
      <Typography.Paragraph type="secondary">An app with an assigned exit leaves through it from its next start, and does not start while that exit is down. Apps on the host's address are set on the host.</Typography.Paragraph>
      {props.exits.apps.map((key) => <Form.Item key={key} name={['assign', key]} label={identityKeyText(key)}>
        <Select options={[{ value: any, label: 'Any free exit' }, ...names.map((name) => ({ value: name, label: name }))]} />
      </Form.Item>)}
      {!props.exits.apps.length ? <Typography.Text type="secondary">No app has an identity of its own yet.</Typography.Text> : null}
    </Form>
  </Modal>;
}
