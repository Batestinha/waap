import {
  useWatch, useForm, Field, useFeedback, Alert, Button, Form, Input, Modal, Popconfirm, Radio, Select, Space,
  Upload, BodyText, BodyParagraph, TextArea, FileDrop, RadioGroup,
} from "#ui";

import type { ReactElement } from 'react';
import { useState } from 'react';

import { Globe, KeyRound, Upload as UploadIcon } from "lucide-react";
import { Pencil, Plus, Trash2 } from "#ui/icons";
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
  const { message } = useFeedback();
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
  const { message } = useFeedback();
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
        <Button variant="primary" icon={<Plus size={15} />} onClick={() => setAdding(true)}>Add exit</Button>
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
              okButtonProps={{ destructive: true }} disabled={Boolean(refusal)} onConfirm={() => remove(exit.name)}>
              <Button size="small" destructive icon={<Trash2 size={14} />} disabled={Boolean(refusal)} title={refusal ?? undefined}
                busy={removing === exit.name} aria-label={`Remove ${exit.name}`}>Remove</Button>
            </Popconfirm>} />;
        })}
        {!exits.exits.length ? <BodyText type="secondary">No exits yet.</BodyText> : null}
      </div>
      {exits.keys.length ? <div className="primary-device-exit-keys">
        <BodyText strong>Keys the host made, not used yet</BodyText>
        {exits.keys.map((key) => <div key={key.name} className="primary-device-exit-key">
          <KeyRound size={14} />
          <span>{key.name}: register this public key with the provider, then add the exit with its config (without PrivateKey)</span>
          <BodyText code copyable>{key.publicKey}</BodyText>
        </div>)}
      </div> : null}
      {exits.recent.length ? <div className="primary-device-exit-recent">
        <BodyText strong>Recent answers from the host</BodyText>
        {exits.recent.map((result) => <BodyText key={result.id} {...(result.ok ? {} : { type: 'danger' as const })}>
          {formatWhen(result.at)}: {result.message}
        </BodyText>)}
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
  const { message } = useFeedback();
  const [form] = useForm<AddForm>();
  const [saving, setSaving] = useState(false);
  const [making, setMaking] = useState(false);
  const [keys, setKeys] = useState(props.exits.keys);
  const name = (useWatch('name', form) ?? '').trim();
  const keySource = useWatch('key', form) ?? 'config';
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
      <Button key="save" variant="primary" busy={saving} disabled={!props.exits.canSeal || (keySource === 'host' && !madeKey)} onClick={() => form.submit()}>Add exit</Button>
    ]}>
    {!props.exits.canSeal ? <Alert type="warning" showIcon className="primary-device-identity-alert" message="The host cannot open sealed configs"
      description="It needs python3-cryptography. No config is sent until it can." /> : null}
    <Form<AddForm> form={form} layout="vertical" initialValues={{ name: '', key: 'config', config: '' }} onFinish={(values) => void save(values)}>
      <Field name="name" label="Name" extra="Letters, digits, dots, dashes and underscores, such as the provider's server name."
        rules={[{ required: true, message: 'Give the exit a name.' }, { pattern: NAME_PATTERN, message: 'Letters, digits, ".", "_" and "-", starting with a letter or digit, 64 at most.' },
          { validator: async (_rule, value: string) => { if (props.exits.exits.some((exit) => exit.name === (value ?? '').trim())) throw new Error('An exit has this name already.'); } }]}>
        <Input maxLength={64} autoComplete="off" />
      </Field>
      <Field name="key" label="Its private key">
        <RadioGroup>
          <Space direction="vertical">
            <Radio value="config">In the provider's config (it is sealed for the host before it is stored; only the host opens it)</Radio>
            <Radio value="host">The host makes it (no private key passes through the console): for providers and servers that take your own public key</Radio>
          </Space>
        </RadioGroup>
      </Field>
      {keySource === 'host' ? <div className="primary-device-exit-make">
        {madeKey
          ? <Alert type="success" showIcon message="Register this public key with the provider, then paste the config it gives you (without PrivateKey)"
            description={<BodyText code copyable>{madeKey.publicKey}</BodyText>} />
          : <Button icon={<KeyRound size={15} />} busy={making} disabled={!NAME_PATTERN.test(name)} onClick={() => void makeKey()}>Make the key</Button>}
      </div> : null}
      <Field name="config" label="The WireGuard config" extra="A wg-quick config: [Interface] with Address and DNS, [Peer] with PublicKey, AllowedIPs = 0.0.0.0/0 and Endpoint. Drop the .conf file or paste it."
        rules={[{ required: true, message: 'Add the config.' }, { max: 16384, message: 'A config is 16 KiB at most.' }]}>
        <TextArea rows={8} spellCheck={false} autoComplete="off" className="primary-device-exit-config" placeholder={'[Interface]\nAddress = …\nDNS = …\n\n[Peer]\nPublicKey = …\nAllowedIPs = 0.0.0.0/0\nEndpoint = …'} />
      </Field>
      <FileDrop accept=".conf,text/plain" maxCount={1} showUploadList={false}
        beforeUpload={(file) => {
          void file.text().then((text) => form.setFieldsValue({ config: text, ...(form.getFieldValue('name') ? {} : { name: file.name.replace(/\.conf$/i, '').slice(0, 64) }) }));
          return false;
        }}>
        <p className="m-0 flex justify-center text-primary"><UploadIcon size={22} /></p>
        <p className="m-0 mt-2 text-body-md">Drop a .conf file here, or click to choose one</p>
      </FileDrop>
    </Form>
  </Modal>;
}

interface SettingsForm {
  whenFull: 'refuse' | 'share';
  assign: Record<string, string>;
}

function ExitSettingsModal(props: { exits: ExitsView; onClose: () => void; answered: (result: ExitResult, done: string) => boolean }): ReactElement {
  const { message } = useFeedback();
  const [form] = useForm<SettingsForm>();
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
      <Button key="save" variant="primary" busy={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<SettingsForm> form={form} layout="vertical" onFinish={(values) => void save(values)}
      initialValues={{ whenFull: props.exits.whenFull ?? 'refuse', assign: Object.fromEntries(props.exits.apps.map((key) => [key, props.exits.assign[key] ?? any])) }}>
      <Field name="whenFull" label="Host allocation fallback"
        extra="The Separate identities setting governs account placement. New dedicated accounts use free exits from this pool.">
        <RadioGroup>
          <Space direction="vertical">
            <Radio value="refuse">Waits: its app does not start until an exit is free</Radio>
            <Radio value="share">Shares the exit with the fewest identities</Radio>
          </Space>
        </RadioGroup>
      </Field>
      <BodyText strong>Assigned exits</BodyText>
      <BodyParagraph type="secondary">An app with an assigned exit leaves through it from its next start, and does not start while that exit is down. Apps on the host's address are set on the host.</BodyParagraph>
      {props.exits.apps.map((key) => <Field key={key} name={['assign', key]} label={identityKeyText(key)}>
        <Select options={[{ value: any, label: 'Any free exit' }, ...names.map((name) => ({ value: name, label: name }))]} />
      </Field>)}
      {!props.exits.apps.length ? <BodyText type="secondary">No app has an identity of its own yet.</BodyText> : null}
    </Form>
  </Modal>;
}
