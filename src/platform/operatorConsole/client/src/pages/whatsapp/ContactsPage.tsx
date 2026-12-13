import { useEffect, useState } from 'react';
import { Alert, App, Button, Input, Select, Space, Typography } from '@m3/ui';
import { api, errorMessage } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { Bell, Building2, Contact, Shield, Users } from 'lucide-react';
import type { ReactNode } from 'react';
import { FactList } from '../../components/modern';
import { WhatsAppInfoPane, type WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';

/** Contact management stays with the selected conversation: one page of sections, like the group panel. */
export function ContactSettingsPanel(props: { runtimeBindingId: string; chatId: string; label: string; contact?: Record<string, unknown> | undefined; refreshKey: number; onAuthLost: () => void; groups: ReadonlyMap<string, string>; onOpenChat: (chatId: string, label?: string) => void; onShareContact: (label: string, phone: string) => void; chatSettings: ReactNode; extraPages?: WhatsAppInfoPage[] | undefined }) {
  const { modal, message } = App.useApp();
  const [profile, setProfile] = useState<Record<string, unknown>>();
  const [profileError, setProfileError] = useState('');
  const [loading, setLoading] = useState(false);
  const [profileRevision, setProfileRevision] = useState(0);
  const { runtimeBindingId, chatId } = props;

  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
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
    }).finally(() => {
      if (!controller.signal.aborted) setLoading(false);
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
        <Select aria-label="Primary device address book" placeholder="Choose where to save"
          defaultValue={syncToAddressBook === undefined ? undefined : syncToAddressBook ? 'phone' : 'whatsapp'}
          options={[{ value: 'phone', label: 'Sync to the primary device address book' }, { value: 'whatsapp', label: 'Save in WhatsApp only' }]}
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
  const phone = stringValue(profile?.number, stringValue(props.contact?.phoneNumber));
  const photo = stringValue(profile?.profilePictureUrl);
  const profileName = stringValue(profile?.name, props.label);
  const business = asRecord(profile?.businessProfile);
  const commonGroups = asArray(profile?.commonGroups).map(value => {
    if (typeof value === 'string') return value;
    return stringValue(asRecord(value)._serialized);
  }).filter(id => id.endsWith('@g.us'));
  const blockAction = profile?.blocked === true ? 'Unblock' : 'Block';
  const refresh = () => setProfileRevision(value => value + 1);
  const pages: WhatsAppInfoPage[] = [
    { id: 'contact', title: 'Contact details', icon: Contact,
      detail: profile?.saved === true ? 'Saved' : undefined,
      content: <Space wrap>
        <Button disabled={Boolean(profileError) || typeof profile?.saved !== 'boolean'} onClick={editContact}>{profile?.saved ? 'Edit contact' : 'Save contact'}</Button>
        {phone ? <Button onClick={() => props.onShareContact(profileName, phone)}>Share contact</Button> : null}
        {profile?.saved === true && !profileError ? <Button danger onClick={() => modal.confirm({
          title: 'Remove saved contact?',
          onOk: () => changeContact({ kind: 'remove' })
        })}>Remove saved contact</Button> : null}
      </Space> },
    { id: 'groups', title: 'Groups in common', icon: Users,
      detail: Array.isArray(profile?.commonGroups) ? String(commonGroups.length) : undefined,
      content: commonGroups.length ? <Space direction="vertical" className="full-width">
        {commonGroups.map(id => <Button key={id} type="text" onClick={() => props.onOpenChat(id, props.groups.get(id))}>
          {props.groups.get(id) ?? 'Unnamed group'}
        </Button>)}
      </Space> : <Typography.Text type="secondary">
        {Array.isArray(profile?.commonGroups) ? 'No groups in common' : 'Common groups unavailable'}
      </Typography.Text> },
    { id: 'chat-settings', title: 'Notifications, privacy and media', icon: Bell, content: props.chatSettings }, ...(props.extraPages ?? [])
  ];
  if (Object.keys(business).length) pages.push({ id: 'business', title: 'Business profile', icon: Building2,
    content: <>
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
    </> });
  return <WhatsAppInfoPane title={profileName} avatarUrl={photo.startsWith('https://') ? photo : undefined}
    subtitle={phone ? (phone.startsWith('+') ? phone : `+${phone}`) : undefined}
    description={stringValue(profile?.about)} pages={pages} refresh={refresh} loading={loading}
    feedback={profileError ? <Alert type={profile ? 'warning' : 'error'} showIcon message="Could not read the contact from WhatsApp"
      action={<Button loading={loading} onClick={refresh}>Retry</Button>} /> : null}
    technical={<Space direction="vertical"><Typography.Text copyable>{chatId}</Typography.Text>
      {profileError ? <Typography.Text>{profileError}</Typography.Text> : null}</Space>}
    footer={typeof profile?.blocked === 'boolean' && !profileError ? <Button type="text" danger={blockAction === 'Block'} icon={<Shield size={16} />}
      onClick={() => modal.confirm({ title: `${blockAction} ${profileName}?`,
        onOk: () => changeContact({ kind: blockAction.toLowerCase() }) })}>{blockAction} contact</Button> : null} />;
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
