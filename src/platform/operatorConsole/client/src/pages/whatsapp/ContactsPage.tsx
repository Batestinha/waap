import { useEffect, useState } from 'react';
import { Alert, App, Avatar, Button, Input, Select, Space, Typography } from 'antd';
import { useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { FactList, Section, SettingRow, StatusLabel } from '../../components/modern';
import { ProviderOperationsPanel } from './ProviderOperationsPanel';

const PLANE_LABELS: Record<string, string> = { group_member: 'Group member', group_admin: 'Group administrator', bot_admin: 'Bot administrator' };

/** Contact management stays with the selected conversation: one page of sections, like the group panel. */
export function ContactSettingsPanel(props: { runtimeBindingId: string; chatId: string; label: string; contact?: Record<string, unknown> | undefined; refreshKey: number; onAuthLost: () => void; groups: ReadonlyMap<string, string>; onOpenChat: (chatId: string, label?: string) => void; onShareContact: (label: string, phone: string) => void }) {
  const { modal, message } = App.useApp();
  const [plane, setPlane] = useState('group_member');
  const [showActions, setShowActions] = useState(false);
  const [profile, setProfile] = useState<Record<string, unknown>>();
  const [profileError, setProfileError] = useState('');
  const [profileRevision, setProfileRevision] = useState(0);
  const { runtimeBindingId, chatId } = props;

  useEffect(() => {
    const controller = new AbortController();
    void api<Record<string, unknown>>('/api/v1/whatsapp/contact-actions', {
      method: 'POST', signal: controller.signal,
      bodyJson: { runtimeBindingId, chatId, operation: { kind: 'inspect' } }
    }).then(value => {
      if (!controller.signal.aborted) {
        setProfile(value);
        setProfileError('');
      }
    }).catch(error => {
      if (!controller.signal.aborted) setProfileError(errorMessage(error));
    });
    return () => controller.abort();
  }, [runtimeBindingId, chatId, profileRevision]);

  const changeContact = async (operation: Record<string, unknown>) => {
    const result = await api<{ completed?: boolean }>('/api/v1/whatsapp/contact-actions', {
      method: 'POST', bodyJson: { runtimeBindingId, chatId, operation, confirm: true }
    });
    if (result.completed === false) throw new Error('WhatsApp declined the change.');
    setProfileRevision(value => value + 1);
    void message.success('WhatsApp accepted the change.');
  };

  const editContact = () => {
    let firstName = stringValue(profile?.firstName, stringValue(profile?.savedName, props.label));
    let lastName = stringValue(profile?.savedName).startsWith(firstName + ' ')
      ? stringValue(profile?.savedName).slice(firstName.length).trim() : '';
    let syncToAddressBook = typeof profile?.syncToAddressBook === 'boolean' ? profile.syncToAddressBook
      : profile?.saved === false ? true : undefined;
    modal.confirm({
      title: profile?.saved === true ? 'Edit saved contact' : 'Save contact',
      content: <Space direction="vertical" className="full-width">
        <Input aria-label="First name" placeholder="First name" defaultValue={firstName} onChange={event => { firstName = event.target.value; }} />
        <Input aria-label="Last name" placeholder="Last name" defaultValue={lastName} onChange={event => { lastName = event.target.value; }} />
        <Select aria-label="Phone address book" placeholder="Choose where to save"
          defaultValue={syncToAddressBook === undefined ? undefined : syncToAddressBook ? 'phone' : 'whatsapp'}
          options={[{ value: 'phone', label: 'Sync to phone address book' }, { value: 'whatsapp', label: 'Save in WhatsApp only' }]}
          onChange={value => { syncToAddressBook = value === 'phone'; }} />
      </Space>,
      okText: 'Save',
      onOk: async () => {
        if (!firstName.trim()) throw new Error('Enter a first name.');
        if (syncToAddressBook === undefined) throw new Error('Choose where to save the contact.');
        await changeContact({ kind: 'edit-address-book', firstName, lastName, syncToAddressBook });
      }
    });
  };
  const detail = useOptionalPageData<{ sources: string[]; accessPlanes: string[]; phoneNumber?: string; scopesAndRoles: unknown[] }>(withQueryParams('/api/v1/whatsapp/contact-access', { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId }), props.refreshKey, props.onAuthLost);
  const changeAccess = (grant: boolean) => modal.confirm({
    title: grant ? `Give ${props.label} access?` : `Remove ${props.label}'s manual access?`,
    content: `${PLANE_LABELS[plane] ?? plane}. Access from ownership, roles and group membership is not changed.`,
    onOk: async () => { await api('/api/v1/whatsapp/contact-access', { method: 'POST', bodyJson: { runtimeBindingId: props.runtimeBindingId, chatId: props.chatId, plane, grant, confirm: true } }); detail.reload(); }
  });
  const planes = asArray(detail.data?.accessPlanes).map(String);
  const roles = asArray(detail.data?.scopesAndRoles).map(asRecord);
  const phone = stringValue(profile?.number, stringValue(detail.data?.phoneNumber, stringValue(props.contact?.phoneNumber)));
  const photo = stringValue(profile?.profilePictureUrl);
  const profileName = stringValue(profile?.name, props.label);
  const business = asRecord(profile?.businessProfile);
  const commonGroups = asArray(profile?.commonGroups).map(value => {
    if (typeof value === 'string') return value;
    return stringValue(asRecord(value)._serialized);
  }).filter(id => id.endsWith('@g.us'));
  const blockAction = profile?.blocked === true ? 'Unblock' : 'Block';
  return <div className="contact-settings">
    <Section>
      <Space size="middle">
        <Avatar size={64} src={photo.startsWith('https://') ? photo : undefined}>{profileName.slice(0, 1)}</Avatar>
        <Typography.Title level={4}>{profileName}</Typography.Title>
      </Space>
      {profileError ? <Alert type="warning" showIcon message={profileError} /> : null}
      <FactList facts={[
        { label: 'About', value: stringValue(profile?.about, profile ? 'Unavailable' : 'Loading…') },
        { label: 'Saved contact', value: profile?.saved === true ? 'Yes' : profile?.saved === false ? 'No' : 'Unknown' },
        { label: 'Blocked', value: profile?.blocked === true ? 'Yes' : profile?.blocked === false ? 'No' : 'Unknown' },
        { label: 'Phone', value: phone ? (phone.startsWith('+') ? phone : `+${phone}`) : 'Unknown' },
        { label: 'In the bot’s contacts', value: props.contact?.botContact ? 'Yes' : 'No' },
        { label: 'WhatsApp ID', value: null, copy: props.chatId, technical: true }
      ]} />
      <Space wrap>
        <Button onClick={editContact}>{profile?.saved === true ? 'Edit contact' : 'Save contact'}</Button>
        {phone ? <Button onClick={() => props.onShareContact(profileName, phone)}>Share contact</Button> : null}
        {profile?.blocked !== undefined ? <Button danger={blockAction === 'Block'} onClick={() => modal.confirm({
          title: blockAction + ' ' + profileName + '?',
          onOk: () => changeContact({ kind: blockAction.toLowerCase() })
        })}>{blockAction}</Button> : null}
        {profile?.saved === true ? <Button danger onClick={() => modal.confirm({
          title: 'Remove saved contact?',
          onOk: () => changeContact({ kind: 'remove' })
        })}>Remove saved contact</Button> : null}
      </Space>
    </Section>
    <Section title="Groups in common">
      {commonGroups.length ? <Space wrap>
        {commonGroups.map(id => <Button key={id} onClick={() => props.onOpenChat(id, props.groups.get(id))}>
          {props.groups.get(id) ?? id}
        </Button>)}
      </Space> : <Typography.Text type="secondary">
        {Array.isArray(profile?.commonGroups) ? 'No groups in common' : 'Common groups unavailable'}
      </Typography.Text>}
    </Section>
    {Object.keys(business).length ? <Section title="Business profile">
      <FactList facts={[
        { label: 'Category', value: asArray(business.Categories).map(value => stringValue(asRecord(value).Name)).filter(Boolean).join(', ') || null },
        { label: 'Address', value: stringValue(business.Address) || null },
        { label: 'Email', value: stringValue(business.Email) || null },
        { label: 'Hours', value: asArray(business.BusinessHours).map(value => {
          const item = asRecord(value);
          return [stringValue(item.DayOfWeek), stringValue(item.OpenTime), stringValue(item.CloseTime)].filter(Boolean).join(' ');
        }).filter(Boolean).join(' · ') || null }
      ]} />
      <ContactCatalog runtimeBindingId={runtimeBindingId} chatId={chatId} />
    </Section> : null}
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
    <Section title="WhatsApp actions" description="Additional WhatsApp contact operations."
      actions={showActions ? undefined : <Button size="small" onClick={() => setShowActions(true)}>Show</Button>}>
      {showActions ? <ProviderOperationsPanel runtimeBindingId={props.runtimeBindingId} chatId={props.chatId} target="contact" /> : <Typography.Text type="secondary">Actions load when you open them.</Typography.Text>}
    </Section>
  </div>;
}

function ContactCatalog(props: { runtimeBindingId: string; chatId: string }) {
  type Product = { id: string; name: string; description?: string; url?: string };
  const [products, setProducts] = useState<Product[]>();
  const [websites, setWebsites] = useState<string[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  async function load() {
    setBusy(true);
    setError('');
    try {
      const result = await api<{ products: Product[]; cursor?: string; websites?: string[] }>('/api/v1/whatsapp/contact-actions', {
        method: 'POST',
        bodyJson: {
          ...props,
          operation: { kind: 'business-catalog', ...(cursor ? { cursor } : {}) }
        }
      });
      setProducts(current => [...(current ?? []), ...result.products]);
      setCursor(result.cursor);
      if (result.websites) setWebsites(result.websites);
    } catch (error) {
      setError(errorMessage(error));
    } finally {
      setBusy(false);
    }
  }

  return <Space direction="vertical" className="full-width">
    {!products || cursor ? <Button loading={busy} onClick={() => void load()}>{products ? 'More products' : 'View catalog'}</Button> : null}
    {error ? <Alert type="info" showIcon message={error} /> : null}
    {websites.filter(url => /^https?:\/\//i.test(url)).map(url => <Typography.Link key={url} href={url} target="_blank" rel="noopener noreferrer">{url}</Typography.Link>)}
    {products?.length === 0 ? <Typography.Text type="secondary">No catalog products available</Typography.Text> : null}
    {products?.map(product => <div className="m-row" key={product.id}>
      <span className="m-row-copy">
        <strong>{product.name}</strong>
        {product.description ? <Typography.Text type="secondary">{product.description}</Typography.Text> : null}
      </span>
      {product.url && /^https?:\/\//i.test(product.url) ? <Button href={product.url} target="_blank" rel="noopener noreferrer">Open</Button> : null}
    </div>)}
  </Space>;
}
