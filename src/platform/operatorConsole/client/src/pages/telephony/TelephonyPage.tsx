import type { ReactElement } from 'react';
import { useEffect, useState } from 'react';
import { Alert, App, Button, Drawer, Form, Input, InputNumber, Modal, Popconfirm, Select, Switch, Tabs, Typography } from 'antd';
import { Activity, Bell, MessageSquare, Pencil, Play, Plus, RefreshCw, Server, Smartphone, Trash2, Unplug } from 'lucide-react';
import { api, errorMessage } from '../../api/client';
import { useOptionalPageData } from '../../app/hooks';
import type { RoutedPageProps } from '../../app/routes';
import { AsyncBoundary } from '../../components/AsyncState';
import {
  EmptyState, EntityRow, FactList, MetricGrid, MetricTile, RowIcon, Section, StatusLabel, Toolbar, formatWhen, toneForSeverity
} from '../../components/modern';
import {
  blankRule, EVENT_NAMES, HOLDER_NAMES, isTelephonyStatusView, modemTone, money, profileTitle, PROOF_NAMES, retentionState, signalText,
  TELEPHONY_API, type CarrierRule, type CarrierRuleBody, type QualifyingEvent, type RetentionTarget, type TelephonyProfileView, type TelephonyStatusView
} from './telephonyModel';

/**
 * The modem and eSIM card that hold the bots' numbers: which number each profile carries and what keeps it alive by its
 * carrier's rules, the rules themselves (data, edited here), and the SMS, calls and warnings of the last days.
 */
export function TelephonyPage(props: RoutedPageProps): ReactElement {
  const state = useOptionalPageData<unknown>(props.page.apiPath ?? `${TELEPHONY_API}/status`, props.refreshKey, props.onAuthLost);
  return <AsyncBoundary state={state}>
    {(data) => isTelephonyStatusView(data) && data.available
      ? <TelephonyContent status={data} reload={state.reload} />
      : <div className="m-page telephony-page">
        <EmptyState icon={<Smartphone size={22} />} title="This install has no telephony service"
          description="WhatsApp's codes are entered by hand when a number registers, and nothing keeps prepaid numbers alive here." />
      </div>}
  </AsyncBoundary>;
}

function TelephonyContent(props: { status: TelephonyStatusView; reload: () => void }): ReactElement {
  const { status } = props;
  const hello = status.hello;
  const profiles = status.profiles ?? [];
  const [editing, setEditing] = useState<string | null>(null);
  const selected = profiles.find((profile) => profile.id === editing) ?? null;
  if (!status.reachable) {
    return <div className="m-page telephony-page">
      <Alert type="error" showIcon message="The telephony service does not answer" description={status.problem} />
      <EmptyState icon={<Unplug size={22} />} title="No modem to show"
        description="Check that the modem is plugged in and its service runs. Meanwhile WhatsApp's codes are entered by hand." />
    </div>;
  }
  const atRisk = profiles.filter((profile) => profile.retention.state === 'failed' || profile.retention.state === 'due').length;
  return <div className="m-page telephony-page">
    <Toolbar
      start={<>
        <StatusLabel tone={hello?.busy ? 'info' : 'ok'}>{hello?.holder ? HOLDER_NAMES[hello.holder] : 'Idle'}</StatusLabel>
        <Typography.Text type="secondary">Updated {formatWhen(new Date())}</Typography.Text>
      </>}
      end={<Button icon={<RefreshCw size={15} />} onClick={props.reload} aria-label="Refresh" />}
    />
    {status.problem ? <Alert type="error" showIcon message={status.problem} /> : null}
    <MetricGrid label="Telephony summary">
      <MetricTile icon={<Smartphone size={15} />} label="Modem" value={hello?.modem.present ? hello.modem.model ?? 'Connected' : 'Missing'}
        detail={hello?.modem.network?.signal != null ? `Signal ${hello.modem.network.signal}%` : undefined} tone={modemTone(hello)} />
      <MetricTile icon={<Activity size={15} />} label="Network" value={signalText(hello)} tone={modemTone(hello)} />
      <MetricTile icon={<Server size={15} />} label="Card" value={hello?.card.present ? `${profiles.length} ${profiles.length === 1 ? 'number' : 'numbers'}` : 'Not read'}
        detail={hello?.card.freeBytes != null ? `${Math.round(hello.card.freeBytes / 1024)} KB free` : undefined}
        tone={hello?.card.present ? 'ok' : 'critical'} />
      <MetricTile icon={<Bell size={15} />} label="At risk" value={atRisk ? `${atRisk} ${atRisk === 1 ? 'number' : 'numbers'}` : 'None'}
        tone={atRisk ? 'warning' : 'ok'} />
    </MetricGrid>
    <Tabs items={[
      { key: 'numbers', label: 'Numbers', children: <ProfilesSection status={status} onEdit={setEditing} reload={props.reload} /> },
      { key: 'carriers', label: 'Carriers', children: <CarriersSection status={status} reload={props.reload} /> },
      { key: 'activity', label: 'SMS, calls and warnings', children: <ActivitySection status={status} /> }
    ]} />
    <Section title="Modem details">
      <FactList facts={[
        { label: 'Model', value: hello?.modem.model ?? null },
        { label: 'Firmware', value: hello?.modem.firmware ?? null, technical: true },
        { label: 'Service revision', value: hello?.revision ?? null, technical: true }
      ]} />
    </Section>
    <ProfileDrawer profile={selected} carriers={status.carriers ?? []} onClose={() => setEditing(null)} reload={props.reload} />
  </div>;
}

// ---- Numbers ------------------------------------------------------------------------------------

function ProfilesSection(props: { status: TelephonyStatusView; onEdit: (id: string) => void; reload: () => void }): ReactElement {
  const profiles = props.status.profiles ?? [];
  const carriers = new Map((props.status.carriers ?? []).map((carrier) => [carrier.id, carrier.rule.name]));
  const [adding, setAdding] = useState(false);
  return <Section title="Numbers on the card"
    description="One profile is active at a time: a number receives its SMS while its profile is active, and queued SMS arrive at its next visit."
    actions={<Button icon={<Plus size={15} />} onClick={() => setAdding(true)}>Add eSIM profile</Button>}>
    {profiles.length ? <div className="m-list">
      {profiles.map((profile) => {
        const state = retentionState(profile);
        const subtitle = [
          profile.account ? profile.phoneNumber : null,
          profile.carrier ? carriers.get(profile.carrier) ?? profile.carrier : 'No carrier rule',
          profile.balance ? `Balance ${money(profile.balance.amount)}` : null,
          profile.retention.dueAt && profile.retention.state !== 'not-configured' ? `Next activity ${formatWhen(profile.retention.dueAt)}` : null,
          profile.enabled ? 'Active now' : null,
          profile.home ? 'Home' : null
        ].filter(Boolean).join(' · ');
        return <EntityRow key={profile.id}
          leading={<RowIcon tone={state.tone}><Smartphone size={16} /></RowIcon>}
          title={profileTitle(profile)}
          subtitle={subtitle}
          meta={<StatusLabel tone={state.tone}>{state.text}</StatusLabel>}
          onClick={() => props.onEdit(profile.id)}
          ariaLabel={`Manage ${profileTitle(profile)}`}
          trailing={<Button size="small" icon={<Pencil size={14} />} onClick={() => props.onEdit(profile.id)} aria-label={`Manage ${profileTitle(profile)}`}>Manage</Button>}
        />;
      })}
    </div> : <EmptyState compact icon={<Smartphone size={22} />} title="No profiles on the card"
      description="Add an eSIM profile with the activation code from the carrier's QR code." />}
    <DownloadModal open={adding} carriers={props.status.carriers ?? []} onClose={() => { setAdding(false); props.reload(); }} />
  </Section>;
}

function ProfileDrawer(props: { profile: TelephonyProfileView | null; carriers: CarrierRule[]; onClose: () => void; reload: () => void }): ReactElement {
  const { profile } = props;
  return <Drawer open={Boolean(profile)} onClose={props.onClose} width={560} destroyOnHidden
    title={profile ? profileTitle(profile) : ''}>
    {profile ? <Tabs items={[
      { key: 'details', label: 'Details', children: <ProfileDetails profile={profile} reload={props.reload} /> },
      { key: 'settings', label: 'Settings', children: <ProfileSettings profile={profile} carriers={props.carriers} reload={props.reload} /> },
      { key: 'ussd', label: 'USSD', children: <UssdTest profile={profile} /> },
      { key: 'delete', label: 'Delete', children: <DeleteProfile profile={profile} onDeleted={() => { props.onClose(); props.reload(); }} /> }
    ]} /> : null}
  </Drawer>;
}

function ProfileDetails(props: { profile: TelephonyProfileView; reload: () => void }): ReactElement {
  const { message } = App.useApp();
  const { profile } = props;
  const [running, setRunning] = useState(false);
  const run = async (force: boolean) => {
    setRunning(true);
    try {
      await api(`${TELEPHONY_API}/profiles/${encodeURIComponent(profile.id)}/retention`, { method: 'POST', bodyJson: { force } });
      message.success(force ? 'The activity runs now. It takes a few minutes.' : 'A visit is queued.');
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setRunning(false);
    }
  };
  const retention = profile.retention;
  return <>
    {retention.detail ? <Alert type={retention.state === 'failed' ? 'error' : 'info'} showIcon message={retention.detail} /> : null}
    <FactList facts={[
      { label: 'Number', value: profile.phoneNumber },
      { label: 'WhatsApp account', value: profile.account?.displayName ?? (profile.account ? 'An account of this console' : null) },
      { label: 'Operator', value: profile.serviceProvider },
      { label: 'Balance', value: profile.balance ? `${money(profile.balance.amount)} (read ${formatWhen(profile.balance.readAt)})` : null },
      { label: 'Valid until', value: profile.validUntil },
      { label: 'Last activity that counted', value: profile.lastQualifyingAt
        ? `${profile.lastQualifyingEvent ? EVENT_NAMES[profile.lastQualifyingEvent] : 'Activity'}, ${formatWhen(profile.lastQualifyingAt)}` : 'None seen yet' },
      { label: 'Next activity', value: retention.dueAt ? formatWhen(retention.dueAt) : null },
      { label: 'Carrier window ends', value: retention.windowEndsAt ? formatWhen(retention.windowEndsAt) : null },
      { label: 'Next visit', value: retention.nextVisitAt ? formatWhen(retention.nextVisitAt) : null },
      { label: 'Rule', value: retention.ruleOrigin === 'override' ? 'Carrier rule with this number\'s overrides'
        : retention.ruleOrigin === 'edited' ? 'Carrier rule (edited here)' : retention.ruleOrigin === 'seed' ? 'Carrier rule (as shipped, unconfirmed)' : null },
      { label: 'Last on its network', value: profile.lastAttachAt ? formatWhen(profile.lastAttachAt) : null },
      { label: 'ICCID ends in', value: profile.iccidTail },
      { label: 'Profile id', value: profile.id, technical: true, copy: profile.id }
    ]} />
    <div className="telephony-actions">
      <Button icon={<RefreshCw size={15} />} loading={running} onClick={() => void run(false)}>Visit now</Button>
      <Popconfirm title="Run the carrier activity now?"
        description="The modem switches to this number and runs its rule's events (a call or an SMS may cost balance)."
        okText="Run" onConfirm={() => void run(true)}>
        <Button icon={<Play size={15} />} loading={running}>Run activity now</Button>
      </Popconfirm>
    </div>
  </>;
}

interface SettingsForm {
  phoneNumber: string;
  carrier: string | null;
  nickname: string;
  home: boolean;
  inactivityDays: number | null;
  marginDays: number | null;
  visitEveryDays: number | null;
  qualifyingEvents: QualifyingEvent[];
  proof: CarrierRuleBody['proof'] | null;
  lowBalance: number | null;
}

function ProfileSettings(props: { profile: TelephonyProfileView; carriers: CarrierRule[]; reload: () => void }): ReactElement {
  const { message } = App.useApp();
  const { profile } = props;
  const [form] = Form.useForm<SettingsForm>();
  const [saving, setSaving] = useState(false);
  const overrides = profile.overrides;
  const save = async (values: SettingsForm) => {
    setSaving(true);
    try {
      const nextOverrides = {
        ...overrides,
        ...numberOverride('inactivityDays', values.inactivityDays),
        ...numberOverride('marginDays', values.marginDays),
        ...numberOverride('visitEveryDays', values.visitEveryDays),
        ...(values.qualifyingEvents.length ? { qualifyingEvents: values.qualifyingEvents } : {}),
        ...(values.proof ? { proof: values.proof } : {}),
        ...(values.lowBalance !== null ? { lowBalance: values.lowBalance } : {})
      };
      // A blank field inherits the carrier's value again.
      for (const key of ['inactivityDays', 'marginDays', 'visitEveryDays', 'lowBalance'] as const) if (values[key] === null) delete nextOverrides[key];
      if (!values.qualifyingEvents.length) delete nextOverrides.qualifyingEvents;
      if (!values.proof) delete nextOverrides.proof;
      await api(`${TELEPHONY_API}/profiles/${encodeURIComponent(profile.id)}`, { method: 'PATCH', bodyJson: {
        phoneNumber: values.phoneNumber.trim() ? values.phoneNumber.trim() : null,
        carrier: values.carrier,
        nickname: values.nickname.trim() ? values.nickname.trim() : null,
        overrides: nextOverrides,
        ...(values.home && !profile.home ? { home: true } : {})
      } });
      message.success('Saved.');
      props.reload();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  return <Form<SettingsForm> form={form} layout="vertical" onFinish={(values) => void save(values)} initialValues={{
    phoneNumber: profile.phoneNumber ?? '',
    carrier: profile.carrier,
    nickname: profile.nickname ?? '',
    home: profile.home,
    inactivityDays: overrides.inactivityDays ?? null,
    marginDays: overrides.marginDays ?? null,
    visitEveryDays: overrides.visitEveryDays ?? null,
    qualifyingEvents: overrides.qualifyingEvents ?? [],
    proof: overrides.proof ?? null,
    lowBalance: overrides.lowBalance ?? null
  }}>
    <Form.Item name="phoneNumber" label="Number" extra="With its country code. Onboarding finds the profile by this number.">
      <Input placeholder="+351 912 345 678" autoComplete="off" />
    </Form.Item>
    <Form.Item name="carrier" label="Carrier rule">
      <Select allowClear placeholder="None: nothing keeps this number alive"
        options={props.carriers.map((carrier) => ({ value: carrier.id, label: `${carrier.rule.name}${carrier.rule.status === 'unconfirmed' ? ' (unconfirmed)' : ''}` }))} />
    </Form.Item>
    <Form.Item name="nickname" label="Name on this page"><Input maxLength={64} /></Form.Item>
    <Form.Item name="home" label="Home number" valuePropName="checked"
      extra="The modem returns to the home number when nothing else needs it. One number is home.">
      <Switch disabled={profile.home} />
    </Form.Item>
    <Typography.Title level={5}>This number's own values</Typography.Title>
    <Typography.Paragraph type="secondary">Blank fields take the carrier rule's value. The API overrides any other field.</Typography.Paragraph>
    <Form.Item name="inactivityDays" label="Days of inactivity before the carrier acts"><InputNumber min={1} max={3650} /></Form.Item>
    <Form.Item name="marginDays" label="Act this many days before"><InputNumber min={0} max={3650} /></Form.Item>
    <Form.Item name="visitEveryDays" label="Visit every (days)"><InputNumber min={1} max={365} /></Form.Item>
    {/* StringListInput exception: a fixed set of carrier events, picked from the list in the order they are tried. */}
    <Form.Item name="qualifyingEvents" label="Activity that counts, in order">
      <Select mode="multiple" allowClear placeholder="The carrier rule's" options={eventOptions()} />
    </Form.Item>
    <Form.Item name="proof" label="Proof that it counted">
      <Select allowClear placeholder="The carrier rule's" options={proofOptions()} />
    </Form.Item>
    <Form.Item name="lowBalance" label="Warn below this balance"><InputNumber min={0} max={10000} step={0.5} /></Form.Item>
    <Button type="primary" htmlType="submit" loading={saving}>Save</Button>
  </Form>;
}

function numberOverride<K extends 'inactivityDays' | 'marginDays' | 'visitEveryDays'>(key: K, value: number | null): Partial<Record<K, number>> {
  return value === null ? {} : { [key]: value } as Record<K, number>;
}

function UssdTest(props: { profile: TelephonyProfileView }): ReactElement {
  const { message } = App.useApp();
  const [code, setCode] = useState('');
  const [sending, setSending] = useState(false);
  const [result, setResult] = useState<{ reply: string | null; balance: number | null; validUntil: string | null } | null>(null);
  const send = async () => {
    setSending(true);
    setResult(null);
    try {
      setResult(await api(`${TELEPHONY_API}/profiles/${encodeURIComponent(props.profile.id)}/ussd`, { method: 'POST', bodyJson: { code } }));
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSending(false);
    }
  };
  return <>
    <Typography.Paragraph type="secondary">
      Sends a USSD code from this number, e.g. the carrier's balance code, and shows its reply next to what the carrier rule's
      patterns read from it. The modem switches to this number first, which can take a minute or two.
    </Typography.Paragraph>
    <div className="telephony-actions">
      <Input value={code} onChange={(event) => setCode(event.target.value)} placeholder="*#100#" style={{ maxWidth: 200 }} onPressEnter={() => void send()} />
      <Button type="primary" loading={sending} disabled={!/^[*#0-9]{2,30}$/.test(code.trim())} onClick={() => void send()}>Send</Button>
    </div>
    {result ? <FactList facts={[
      { label: 'Reply', value: result.reply ?? 'No reply' },
      { label: 'Balance read', value: result.balance === null ? 'Not read: check the balance pattern' : money(result.balance) },
      { label: 'Valid until read', value: result.validUntil ?? 'Not read' }
    ]} /> : null}
  </>;
}

function DeleteProfile(props: { profile: TelephonyProfileView; onDeleted: () => void }): ReactElement {
  const { message } = App.useApp();
  const [tail, setTail] = useState('');
  const [deleting, setDeleting] = useState(false);
  const remove = async () => {
    setDeleting(true);
    try {
      await api(`${TELEPHONY_API}/profiles/${encodeURIComponent(props.profile.id)}/delete`, { method: 'POST', bodyJson: { iccidTail: tail } });
      message.success('The profile was deleted from the card.');
      props.onDeleted();
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setDeleting(false);
    }
  };
  return <>
    <Alert type="warning" showIcon message="Deleting a profile cannot be undone"
      description="The number stays with the carrier, but this card can no longer use it: getting it back needs a new eSIM from the carrier, which may cost money. A WhatsApp account on this number can no longer receive its codes here." />
    <Typography.Paragraph>Type the last 4 digits of the profile's ICCID ({props.profile.iccidTail}) to confirm.</Typography.Paragraph>
    <div className="telephony-actions">
      <Input value={tail} onChange={(event) => setTail(event.target.value)} maxLength={4} style={{ maxWidth: 120 }} autoComplete="off" />
      <Button danger icon={<Trash2 size={15} />} loading={deleting} disabled={tail !== props.profile.iccidTail} onClick={() => void remove()}>
        Delete from the card
      </Button>
    </div>
  </>;
}

interface DownloadForm { activationCode: string; confirmationCode: string; phoneNumber: string; carrier: string | null; nickname: string }

function DownloadModal(props: { open: boolean; carriers: CarrierRule[]; onClose: () => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<DownloadForm>();
  const [job, setJob] = useState<{ id: string; state: string; error: string | null } | null>(null);
  const [starting, setStarting] = useState(false);
  useEffect(() => {
    if (!job || job.state === 'done' || job.state === 'failed') return undefined;
    const timer = window.setInterval(() => {
      void api<{ id: string; state: string; error: string | null }>(`${TELEPHONY_API}/downloads/${encodeURIComponent(job.id)}`)
        .then(setJob).catch(() => undefined);
    }, 3000);
    return () => window.clearInterval(timer);
  }, [job]);
  const start = async (values: DownloadForm) => {
    setStarting(true);
    try {
      setJob(await api(`${TELEPHONY_API}/downloads`, { method: 'POST', bodyJson: {
        activationCode: values.activationCode.trim(),
        ...(values.confirmationCode.trim() ? { confirmationCode: values.confirmationCode.trim() } : {}),
        ...(values.phoneNumber.trim() ? { phoneNumber: values.phoneNumber.trim() } : {}),
        ...(values.carrier ? { carrier: values.carrier } : {}),
        ...(values.nickname.trim() ? { nickname: values.nickname.trim() } : {})
      } }));
      // The activation code is single-use: it leaves the form once sent.
      form.setFieldValue('activationCode', '');
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setStarting(false);
    }
  };
  const close = () => {
    form.resetFields();
    setJob(null);
    props.onClose();
  };
  const running = Boolean(job && job.state !== 'done' && job.state !== 'failed');
  return <Modal open={props.open} title="Add an eSIM profile" onCancel={close} destroyOnHidden maskClosable={!running}
    footer={job?.state === 'done' || job?.state === 'failed'
      ? <Button onClick={close}>Close</Button>
      : [<Button key="cancel" onClick={close} disabled={running}>Cancel</Button>,
        <Button key="add" type="primary" loading={starting || running} onClick={() => form.submit()}>Add to the card</Button>]}>
    {job?.state === 'done' ? <Alert type="success" showIcon message="The profile is on the card" description="It appears under Numbers. The carrier may take a few minutes to activate it." /> : null}
    {job?.state === 'failed' ? <Alert type="error" showIcon message="The download failed" description={job.error ?? undefined} /> : null}
    {running ? <Alert type="info" showIcon message="Downloading the profile" description="The carrier's server sends the profile to the card: up to a minute." /> : null}
    {!job ? <Form<DownloadForm> form={form} layout="vertical" onFinish={(values) => void start(values)}
      initialValues={{ activationCode: '', confirmationCode: '', phoneNumber: '', carrier: null, nickname: '' }}>
      <Form.Item name="activationCode" label="Activation code" rules={[{ required: true, pattern: /^LPA:1\$/i, message: 'Paste the code from the carrier\'s QR code: LPA:1$…' }]}
        extra="The text behind the carrier's eSIM QR code. It works once: it is not stored or shown again.">
        <Input.Password visibilityToggle autoComplete="off" placeholder="LPA:1$…" />
      </Form.Item>
      <Form.Item name="confirmationCode" label="Confirmation code" extra="Only when the carrier gave one."><Input autoComplete="off" /></Form.Item>
      <Form.Item name="phoneNumber" label="Number" extra="With its country code: onboarding finds the profile by it."><Input placeholder="+351 912 345 678" /></Form.Item>
      <Form.Item name="carrier" label="Carrier rule">
        <Select allowClear placeholder="Choose later" options={props.carriers.map((carrier) => ({ value: carrier.id, label: carrier.rule.name }))} />
      </Form.Item>
      <Form.Item name="nickname" label="Name on this page"><Input maxLength={64} /></Form.Item>
    </Form> : null}
  </Modal>;
}

// ---- Carriers -----------------------------------------------------------------------------------

function CarriersSection(props: { status: TelephonyStatusView; reload: () => void }): ReactElement {
  const carriers = props.status.carriers ?? [];
  const used = new Map<string, number>();
  for (const profile of props.status.profiles ?? []) if (profile.carrier) used.set(profile.carrier, (used.get(profile.carrier) ?? 0) + 1);
  const [editing, setEditing] = useState<{ id: string | null; rule: CarrierRuleBody } | null>(null);
  return <Section title="Carrier rules"
    description="What keeps a prepaid number alive differs per carrier and plan. Each rule is data: change it here when a carrier changes its terms. Rules as shipped are unconfirmed until someone checks the carrier's terms."
    actions={<Button icon={<Plus size={15} />} onClick={() => setEditing({ id: null, rule: blankRule() })}>Add carrier</Button>}>
    <div className="m-list">
      {carriers.map((carrier) => <EntityRow key={carrier.id}
        leading={<RowIcon tone={carrier.rule.status === 'confirmed' ? 'ok' : 'warning'}><Server size={16} /></RowIcon>}
        title={carrier.rule.name}
        subtitle={[
          `${carrier.rule.inactivityDays} days of inactivity, acts ${carrier.rule.marginDays} days before`,
          carrier.rule.qualifyingEvents.map((event) => EVENT_NAMES[event]).join(', then '),
          `${used.get(carrier.id) ?? 0} ${used.get(carrier.id) === 1 ? 'number' : 'numbers'}`,
          carrier.origin === 'seed' ? 'As shipped' : `Version ${carrier.version}, ${formatWhen(carrier.updatedAt)}`
        ].join(' · ')}
        meta={<StatusLabel tone={carrier.rule.status === 'confirmed' ? 'ok' : 'warning'}>{carrier.rule.status === 'confirmed' ? 'Confirmed' : 'Unconfirmed'}</StatusLabel>}
        trailing={<Button size="small" icon={<Pencil size={14} />} onClick={() => setEditing({ id: carrier.id, rule: carrier.rule })}>Edit</Button>}
      />)}
    </div>
    {editing ? <CarrierEditor carrierId={editing.id} rule={editing.rule} inUse={editing.id ? used.get(editing.id) ?? 0 : 0}
      onClose={(changed) => { setEditing(null); if (changed) props.reload(); }} /> : null}
  </Section>;
}

/** The form's shape: nullable sections become switches, lists become text. */
interface CarrierForm {
  id: string;
  name: string;
  status: 'unconfirmed' | 'confirmed';
  source: string;
  inactivityDays: number;
  marginDays: number;
  visitEveryDays: number;
  qualifyingEvents: QualifyingEvent[];
  proof: CarrierRuleBody['proof'];
  useCall: boolean;
  callMinSeconds: number;
  callAnswerSeconds: number;
  callTarget: 'configured-default' | 'next-profile' | 'number';
  callNumber: string;
  useSms: boolean;
  smsTarget: 'configured-default' | 'next-profile' | 'number';
  smsNumber: string;
  smsText: string;
  balanceCode: string;
  balanceRegex: string;
  validityRegex: string;
  ownNumberCode: string;
  useData: boolean;
  dataApn: string;
  dataHost: string;
  chargeSenders: string;
  chargeRegex: string;
  lowBalance: number | null;
  useTopUp: boolean;
  topUpEveryDays: number | null;
  topUpReminderDays: number;
}

function toForm(id: string | null, rule: CarrierRuleBody): CarrierForm {
  return {
    id: id ?? '',
    name: rule.name,
    status: rule.status,
    source: rule.source,
    inactivityDays: rule.inactivityDays,
    marginDays: rule.marginDays,
    visitEveryDays: rule.visitEveryDays,
    qualifyingEvents: rule.qualifyingEvents,
    proof: rule.proof,
    useCall: Boolean(rule.call),
    callMinSeconds: rule.call?.minConnectedSeconds ?? 30,
    callAnswerSeconds: rule.call?.answerTimeoutSeconds ?? 45,
    callTarget: rule.call?.target.kind ?? 'configured-default',
    callNumber: rule.call?.target.kind === 'number' ? `+${rule.call.target.number}` : '',
    useSms: Boolean(rule.sms),
    smsTarget: rule.sms?.target.kind ?? 'next-profile',
    smsNumber: rule.sms?.target.kind === 'number' ? `+${rule.sms.target.number}` : '',
    smsText: rule.sms?.text ?? 'ok',
    balanceCode: rule.ussd.balanceCode ?? '',
    balanceRegex: rule.ussd.balanceRegex ?? '',
    validityRegex: rule.ussd.validityRegex ?? '',
    ownNumberCode: rule.ussd.ownNumberCode ?? '',
    useData: Boolean(rule.data),
    dataApn: rule.data?.apn ?? '',
    dataHost: rule.data?.host ?? '',
    chargeSenders: rule.chargeSms.senders.join(', '),
    chargeRegex: rule.chargeSms.regex ?? '',
    lowBalance: rule.lowBalance,
    useTopUp: Boolean(rule.topUp),
    topUpEveryDays: rule.topUp?.everyDays ?? null,
    topUpReminderDays: rule.topUp?.reminderDays ?? 7
  };
}

function target(kind: CarrierForm['callTarget'], number: string): RetentionTarget {
  return kind === 'number' ? { kind, number: number.replace(/\D/g, '') } : { kind };
}

function fromForm(form: CarrierForm): CarrierRuleBody {
  const text = (value: string) => (value.trim() ? value.trim() : null);
  return {
    name: form.name.trim(),
    status: form.status,
    source: form.source.trim(),
    inactivityDays: form.inactivityDays,
    marginDays: form.marginDays,
    visitEveryDays: form.visitEveryDays,
    qualifyingEvents: form.qualifyingEvents,
    call: form.useCall ? { minConnectedSeconds: form.callMinSeconds, answerTimeoutSeconds: form.callAnswerSeconds, target: target(form.callTarget, form.callNumber) } : null,
    sms: form.useSms ? { target: target(form.smsTarget, form.smsNumber), text: form.smsText.trim() } : null,
    ussd: { balanceCode: text(form.balanceCode), balanceRegex: text(form.balanceRegex), validityRegex: text(form.validityRegex), ownNumberCode: text(form.ownNumberCode) },
    data: form.useData ? { apn: form.dataApn.trim(), host: form.dataHost.trim() } : null,
    chargeSms: { senders: form.chargeSenders.split(',').map((sender) => sender.trim()).filter(Boolean), regex: text(form.chargeRegex) },
    proof: form.proof,
    lowBalance: form.lowBalance,
    topUp: form.useTopUp ? { everyDays: form.topUpEveryDays, reminderDays: form.topUpReminderDays } : null
  };
}

function CarrierEditor(props: { carrierId: string | null; rule: CarrierRuleBody; inUse: number; onClose: (changed: boolean) => void }): ReactElement {
  const { message } = App.useApp();
  const [form] = Form.useForm<CarrierForm>();
  const [saving, setSaving] = useState(false);
  const values = Form.useWatch([], form) as Partial<CarrierForm> | undefined;
  const save = async (input: CarrierForm) => {
    setSaving(true);
    try {
      const id = props.carrierId ?? input.id.trim().toLowerCase();
      await api(`${TELEPHONY_API}/carriers/${encodeURIComponent(id)}`, { method: 'PUT', bodyJson: { rule: fromForm(input) } });
      message.success('The carrier rule is saved. Due dates follow it from now on.');
      props.onClose(true);
    } catch (error) {
      message.error(errorMessage(error));
    } finally {
      setSaving(false);
    }
  };
  const remove = async () => {
    try {
      await api(`${TELEPHONY_API}/carriers/${encodeURIComponent(props.carrierId!)}`, { method: 'DELETE' });
      props.onClose(true);
    } catch (error) {
      message.error(errorMessage(error));
    }
  };
  const targetOptions = [
    { value: 'configured-default', label: 'The install\'s answering number' },
    { value: 'next-profile', label: 'The card\'s next number' },
    { value: 'number', label: 'A number' }
  ];
  return <Modal open width={720} title={props.carrierId ? `Edit ${props.rule.name}` : 'Add a carrier'} onCancel={() => props.onClose(false)} destroyOnHidden
    footer={[
      props.carrierId ? <Popconfirm key="delete" title="Delete this carrier rule?" okText="Delete" onConfirm={() => void remove()} disabled={props.inUse > 0}>
        <Button danger icon={<Trash2 size={15} />} disabled={props.inUse > 0} title={props.inUse > 0 ? 'Numbers still use it' : undefined}>Delete</Button>
      </Popconfirm> : null,
      <Button key="cancel" onClick={() => props.onClose(false)}>Cancel</Button>,
      <Button key="save" type="primary" loading={saving} onClick={() => form.submit()}>Save</Button>
    ]}>
    <Form<CarrierForm> form={form} layout="vertical" initialValues={toForm(props.carrierId, props.rule)} onFinish={(input) => void save(input)}>
      {props.carrierId ? null : <Form.Item name="id" label="Id" rules={[{ required: true, pattern: /^[a-z0-9][a-z0-9-]{1,31}$/, message: '2–32 lowercase letters, digits or dashes' }]}>
        <Input placeholder="e.g. vodafone-prepaid" />
      </Form.Item>}
      <Form.Item name="name" label="Name" rules={[{ required: true }]}><Input maxLength={60} /></Form.Item>
      <Form.Item name="status" label="Checked against the carrier's terms">
        <Select options={[{ value: 'unconfirmed', label: 'Unconfirmed' }, { value: 'confirmed', label: 'Confirmed' }]} />
      </Form.Item>
      <Form.Item name="source" label="Where the values come from"><Input.TextArea rows={2} maxLength={500} /></Form.Item>
      <Typography.Title level={5}>When</Typography.Title>
      <Form.Item name="inactivityDays" label="Days without activity before the carrier stops the number" rules={[{ required: true }]}><InputNumber min={1} max={3650} /></Form.Item>
      <Form.Item name="marginDays" label="Act this many days before that" rules={[{ required: true }]}><InputNumber min={0} max={3650} /></Form.Item>
      <Form.Item name="visitEveryDays" label="Visit every number this often (days), to receive queued SMS and read the balance" rules={[{ required: true }]}>
        <InputNumber min={1} max={365} />
      </Form.Item>
      <Typography.Title level={5}>What counts</Typography.Title>
      {/* StringListInput exception: a fixed set of carrier events, picked from the list in the order they are tried. */}
      <Form.Item name="qualifyingEvents" label="Activity that counts, tried in this order" rules={[{ required: true }]}>
        <Select mode="multiple" options={eventOptions()} />
      </Form.Item>
      <Form.Item name="proof" label="Proof that it counted"><Select options={proofOptions()} /></Form.Item>
      <Form.Item name="useCall" label="Call" valuePropName="checked"><Switch /></Form.Item>
      {values?.useCall ? <div className="telephony-subform">
        <Form.Item name="callMinSeconds" label="Connected for at least (seconds)"><InputNumber min={1} max={600} /></Form.Item>
        <Form.Item name="callAnswerSeconds" label="Give up when not answered within (seconds)"><InputNumber min={10} max={120} /></Form.Item>
        <Form.Item name="callTarget" label="Call"><Select options={targetOptions} /></Form.Item>
        {values.callTarget === 'number' ? <Form.Item name="callNumber" label="Number"><Input placeholder="+351 …" /></Form.Item> : null}
      </div> : null}
      <Form.Item name="useSms" label="SMS" valuePropName="checked"><Switch /></Form.Item>
      {values?.useSms ? <div className="telephony-subform">
        <Form.Item name="smsTarget" label="Send to"><Select options={targetOptions} /></Form.Item>
        {values.smsTarget === 'number' ? <Form.Item name="smsNumber" label="Number"><Input placeholder="+351 …" /></Form.Item> : null}
        <Form.Item name="smsText" label="Text"><Input maxLength={140} /></Form.Item>
      </div> : null}
      <Form.Item name="useData" label="Mobile data" valuePropName="checked"><Switch /></Form.Item>
      {values?.useData ? <div className="telephony-subform">
        <Form.Item name="dataApn" label="APN"><Input /></Form.Item>
        <Form.Item name="dataHost" label="Host to ping"><Input placeholder="e.g. example.com" /></Form.Item>
      </div> : null}
      <Typography.Title level={5}>Balance</Typography.Title>
      <Form.Item name="balanceCode" label="Balance USSD code"><Input placeholder="e.g. *#100#" /></Form.Item>
      <Form.Item name="balanceRegex" label="Balance pattern" extra="A regular expression; the amount is its group named amount, or its first group.">
        <Input placeholder="Saldo:?\s*(?<amount>[0-9]+[.,][0-9]{2})" />
      </Form.Item>
      <Form.Item name="validityRegex" label="Validity pattern" extra="The date is its group named date, or its first group."><Input /></Form.Item>
      <Form.Item name="ownNumberCode" label="USSD code that shows the number"><Input /></Form.Item>
      <Form.Item name="lowBalance" label="Warn below this balance"><InputNumber min={0} max={10000} step={0.5} /></Form.Item>
      <Form.Item name="chargeSenders" label="The carrier's SMS senders" extra="Separated by commas: they recognise its charge, top-up and expiry SMS."><Input /></Form.Item>
      <Form.Item name="chargeRegex" label="Pattern of the carrier's charge SMS"><Input /></Form.Item>
      <Form.Item name="useTopUp" label="The plan needs a top-up every so often" valuePropName="checked"><Switch /></Form.Item>
      {values?.useTopUp ? <div className="telephony-subform">
        <Form.Item name="topUpEveryDays" label="Every (days)"><InputNumber min={1} max={3650} /></Form.Item>
        <Form.Item name="topUpReminderDays" label="Remind this many days before"><InputNumber min={0} max={365} /></Form.Item>
      </div> : null}
    </Form>
  </Modal>;
}

function eventOptions(): Array<{ value: QualifyingEvent; label: string }> {
  return (Object.keys(EVENT_NAMES) as QualifyingEvent[]).map((event) => ({ value: event, label: EVENT_NAMES[event] }));
}

function proofOptions(): Array<{ value: CarrierRuleBody['proof']; label: string }> {
  return (Object.keys(PROOF_NAMES) as Array<CarrierRuleBody['proof']>).map((proof) => ({ value: proof, label: PROOF_NAMES[proof] }));
}

// ---- Activity -----------------------------------------------------------------------------------

function ActivitySection(props: { status: TelephonyStatusView }): ReactElement {
  const names = new Map((props.status.profiles ?? []).map((profile) => [profile.id, profileTitle(profile)]));
  const name = (id: string | null) => (id ? names.get(id) ?? 'A deleted profile' : 'Unknown number');
  const events = props.status.events ?? [];
  const messages = props.status.messages ?? [];
  const calls = props.status.calls ?? [];
  return <>
    <Section title="Warnings" description="Warnings and alerts also reach the notification bell (Numbers and SIM card).">
      {events.length ? <div className="m-list">{events.map((event) => <EntityRow key={event.seq}
        leading={<RowIcon tone={toneForSeverity(event.severity)}><Bell size={16} /></RowIcon>}
        title={event.message} subtitle={`${event.profileId ? name(event.profileId) : 'Modem'} · ${formatWhen(event.at)}`} />)}</div>
        : <EmptyState compact title="No warnings" />}
    </Section>
    <Section title="SMS received" description="WhatsApp codes are masked. Kept for 30 days.">
      {messages.length ? <div className="m-list">{messages.map((sms) => <EntityRow key={sms.id}
        leading={<RowIcon tone={sms.kind === 'whatsapp-code' ? 'info' : 'neutral'}><MessageSquare size={16} /></RowIcon>}
        title={sms.body} subtitle={`${sms.sender} → ${name(sms.profileId)} · ${formatWhen(sms.receivedAt)}`} />)}</div>
        : <EmptyState compact title="No SMS yet" />}
    </Section>
    <Section title="Calls">
      {calls.length ? <div className="m-list">{calls.map((call) => <EntityRow key={call.id}
        leading={<RowIcon tone={call.result === 'connected' ? 'ok' : call.result === 'missed' ? 'warning' : 'neutral'}><Smartphone size={16} /></RowIcon>}
        title={`${call.direction === 'out' ? 'To' : 'From'} ${call.peer ?? 'a hidden number'}`}
        subtitle={`${name(call.profileId)} · ${call.result}${call.connectedSeconds ? `, ${call.connectedSeconds} s` : ''} · ${formatWhen(call.startedAt)}`} />)}</div>
        : <EmptyState compact title="No calls yet" />}
    </Section>
  </>;
}
