import { useFeedback, Alert, Button, Input, ComboBox, Space, BodyText, TextLink } from "#ui";
import { useEffect, useState } from 'react';

import { blockContactLabel, confirmContactBlock, postContactAction, requireCompleted, type ChatOperation } from './conversationActions';
import { api, errorMessage } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { Bell, Building2, Contact, Shield, Users } from '../../components/ActionSymbols';
import type { ReactNode } from 'react';
import { FactList } from '../../components/modern';
import { WhatsAppInfoPane, type WhatsAppInfoPage } from '../../components/WhatsAppInfoPane';

/** Contact management stays with the selected conversation: one page of sections, like the group panel. */
export function ContactSettingsPanel(props: { runtimeBindingId: string; chatId: string; label: string; contact?: Record<string, unknown> | undefined; refreshKey: number; onAuthLost: () => void; groups: ReadonlyMap<string, string>; onOpenChat: (chatId: string, label?: string) => void; onShareContact: (label: string, phone: string) => void; chatSettings: ReactNode; report?: ReactNode; onContactChanged?: (() => void) | undefined; extraPages?: WhatsAppInfoPage[] | undefined }) {
  const { dialogs, toast } = useFeedback();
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

  const changeContact = async (operation: ChatOperation) => {
    try {
      requireCompleted(await postContactAction({ runtimeBindingId, chatId }, operation, true));
    } finally {
      if (operation.kind === 'block' || operation.kind === 'unblock') props.onContactChanged?.();
    }
    setProfileRevision(value => value + 1);
    void toast.success('WhatsApp accepted the change.');
  };

  const editContact = () => {
    let firstName = stringValue(profile?.firstName, stringValue(profile?.savedName, props.label));
    let lastName = stringValue(profile?.savedName).startsWith(firstName + ' ')
      ? stringValue(profile?.savedName).slice(firstName.length).trim() : '';
    let syncToAddressBook = typeof profile?.syncToAddressBook === 'boolean' ? profile.syncToAddressBook
      : profile?.saved === false ? true : undefined;
    dialogs.confirm({
      title: profile?.saved === true ? 'Edit saved contact' : 'Save contact',
      content: <Space direction="vertical" className="full-width">
        <Input aria-label="First name" placeholder="First name" defaultValue={firstName} onChange={event => { firstName = event.target.value; }} />
        <Input aria-label="Last name" placeholder="Last name" defaultValue={lastName} onChange={event => { lastName = event.target.value; }} />
        <ComboBox aria-label="Primary device address book" placeholder="Choose where to save"
          defaultValue={syncToAddressBook === undefined ? undefined : syncToAddressBook ? 'phone' : 'whatsapp'}
          options={[{ value: 'phone', label: 'Sync to the primary device address book' }, { value: 'whatsapp', label: 'Save in WhatsApp only' }]}
          onChange={value => { syncToAddressBook = value === 'phone'; }} />
      </Space>,
      confirm: { label: 'Save', onPress: async () => {
        if (!firstName.trim()) throw new Error('Enter a first name.');
        if (syncToAddressBook === undefined) throw new Error('Choose where to save the contact.');
        await changeContact({ kind: 'edit-address-book', firstName, lastName, syncToAddressBook });
      } },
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
  const refresh = () => setProfileRevision(value => value + 1);
  const pages: WhatsAppInfoPage[] = [
    { id: 'contact', title: 'Contact details', icon: Contact,
      detail: profile?.saved === true ? 'Saved' : undefined,
      content: <Space wrap>
        <Button disabled={Boolean(profileError) || typeof profile?.saved !== 'boolean'} onClick={editContact}>{profile?.saved ? 'Edit contact' : 'Save contact'}</Button>
        {phone ? <Button onClick={() => props.onShareContact(profileName, phone)}>Share contact</Button> : null}
        {profile?.saved === true && !profileError ? <Button destructive onClick={() => dialogs.confirm({
          title: 'Remove saved contact?',
          confirm: { onPress: () => changeContact({ kind: 'remove' }) }
        })}>Remove saved contact</Button> : null}
      </Space> },
    { id: 'groups', title: 'Groups in common', icon: Users,
      detail: Array.isArray(profile?.commonGroups) ? String(commonGroups.length) : undefined,
      content: commonGroups.length ? <Space direction="vertical" className="full-width">
        {commonGroups.map(id => <Button key={id} variant="text" onClick={() => props.onOpenChat(id, props.groups.get(id))}>
          {props.groups.get(id) ?? 'Unnamed group'}
        </Button>)}
      </Space> : <BodyText type="secondary">
        {Array.isArray(profile?.commonGroups) ? 'No groups in common' : 'Common groups unavailable'}
      </BodyText> },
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
    feedback={profileError ? <Alert tone={profile ? 'warning' : 'error'} withIcon title="Could not read the contact from WhatsApp"
      action={<Button busy={loading} onClick={refresh}>Retry</Button>} /> : null}
    technical={<Space direction="vertical"><BodyText copyable>{chatId}</BodyText>
      {profileError ? <BodyText>{profileError}</BodyText> : null}</Space>}
    footer={<Space wrap>{typeof profile?.blocked === 'boolean' && !profileError ? <Button variant="text" destructive={profile.blocked === false} icon={<Shield size={16} />}
      onClick={() => confirmContactBlock(dialogs, profileName, profile.blocked === true, changeContact)}>{blockContactLabel(profile.blocked)}</Button> : null}{props.report}</Space>} />;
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
    {!products || cursor ? <Button busy={busy} onClick={() => void load()}>{products ? 'More products' : 'View catalog'}</Button> : null}
    {error ? <Alert tone="info" withIcon title={error} /> : null}
    {websites.filter(url => /^https?:\/\//i.test(url)).map(url => <TextLink key={url} href={url} target="_blank" rel="noopener noreferrer">{url}</TextLink>)}
    {products?.length === 0 ? <BodyText type="secondary">No catalog products available</BodyText> : null}
    {products?.map(product => <div className="m-row" key={product.id}>
      <span className="m-row-copy">
        <strong>{product.name}</strong>
        {product.description ? <BodyText type="secondary">{product.description}</BodyText> : null}
      </span>
      {product.url && /^https?:\/\//i.test(product.url) ? <Button href={product.url} target="_blank" rel="noopener noreferrer">Open</Button> : null}
    </div>)}
  </Space>;
}
