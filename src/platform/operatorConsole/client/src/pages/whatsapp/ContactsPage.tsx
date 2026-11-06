import { useState } from 'react';
import { useSearchParams } from 'react-router-dom';
import { Alert, App, Button, Card, Descriptions, Empty, Input, List, Select, Space, Tabs, Tag, Typography } from 'antd';
import { MessageCircle, RefreshCw } from 'lucide-react';
import type { RoutedPageProps } from '../../app/routes';
import { useOptionalPageData } from '../../app/hooks';
import { api, errorMessage, runOperatorAction, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { EntityRail, EntityWorkspace, WorkbenchLayout } from '../../components/WorkbenchLayout';
import { AccessPage } from '../access/AccessPage';
import { ProviderOperationsPanel } from './ProviderOperationsPanel';

export function ContactsPage(props:RoutedPageProps) {
  const {message,modal}=App.useApp();
  const runtimeBindingId=props.runtimeContext.selectedRuntimeBindingId;
  const [params,setParams]=useSearchParams();
  const chatId=params.get('chatId') ?? '';
  const [query,setQuery]=useState('');
  const [busy,setBusy]=useState(false);
  const [plane,setPlane]=useState('group_member');
  const directory=useOptionalPageData<Record<string,unknown>>(runtimeBindingId ? withQueryParams('/api/v1/whatsapp/contacts',{runtimeBindingId}) : null,props.refreshKey,props.onAuthLost);
  const accessDetail=useOptionalPageData<{sources:string[];accessPlanes:string[];phoneNumber?:string;scopesAndRoles:unknown[]}>(runtimeBindingId && chatId ? withQueryParams('/api/v1/whatsapp/contact-access',{runtimeBindingId,chatId}) : null,props.refreshKey,props.onAuthLost);
  const rows=asArray(directory.data?.rows).map(asRecord).filter(row => !stringValue(row.wid).endsWith('@g.us'));
  const contact=rows.find(row => row.wid === chatId);
  const label=contact ? stringValue(contact.displayName,stringValue(contact.phoneNumber,chatId)) : chatId;
  const chats=props.manifest.modules.flatMap(module => module.pages).find(page => page.renderer === 'chatArchive');
  if(!runtimeBindingId)return <Alert type="info" message="Select a bot to open its contacts." />;
  const select=(wid:string) => {const next=new URLSearchParams(params);next.set('chatId',wid);next.set('runtimeBindingId',runtimeBindingId);setParams(next);};
  const refresh=async () => {setBusy(true);try{await runOperatorAction('account.refreshKnownAccounts',{runtimeBindingId});directory.reload();}catch(error){message.error(errorMessage(error));}finally{setBusy(false);}};
  const changeAccess=(grant:boolean) => modal.confirm({title:grant ? 'Grant manual bot access' : 'Revoke manual bot access',content:`${label}: ${plane.replaceAll('_',' ')}. Ownership, scoped roles and access inherited from groups are preserved.`,onOk:async () => {await api('/api/v1/whatsapp/contact-access',{method:'POST',bodyJson:{runtimeBindingId,chatId,plane,grant,confirm:true}});directory.reload();accessDetail.reload();}});
  return <Tabs items={[
    {key:'contacts',label:'Contacts',children:<WorkbenchLayout rail={<EntityRail title="Contacts" extra={<Button aria-label="Sync contacts" icon={<RefreshCw size={16}/>} loading={busy} onClick={() => void refresh()} />}>
      <Input.Search placeholder="Start chat: phone or WhatsApp ID" enterButton="Open" onSearch={value => {const target=value.includes('@') ? value.trim() : `${value.replace(/\D/g,'')}@s.whatsapp.net`;if(/^[^\s@]+@(s\.whatsapp\.net|c\.us|lid)$/.test(target))select(target);else message.error('Enter a phone number with country code or a WhatsApp ID.');}} />
      <Input.Search allowClear placeholder="Name, phone or ID" value={query} onChange={event => setQuery(event.target.value)} />
      {directory.error ? <Alert type="error" message={directory.error} /> : null}
      <List loading={directory.loading} dataSource={rows.filter(row => [row.displayName,row.phoneNumber,row.wid,row.lid].join(' ').toLowerCase().includes(query.toLowerCase()))} renderItem={row => <List.Item><Button type={row.wid === chatId ? 'primary' : 'text'} block style={{height:'auto',textAlign:'left',justifyContent:'start'}} onClick={() => select(stringValue(row.wid))}><Space direction="vertical" size={0}><Typography.Text strong>{stringValue(row.displayName,stringValue(row.phoneNumber,stringValue(row.wid)))}</Typography.Text><Typography.Text type="secondary">{stringValue(row.phoneNumber,stringValue(row.wid))}</Typography.Text></Space></Button></List.Item>} locale={{emptyText:'No contacts yet. Sync this account’s address book.'}} />
    </EntityRail>} workspace={<EntityWorkspace title={label || 'Contact'}>{chatId ? <Space direction="vertical" className="full-width" size="large">
      <Button icon={<MessageCircle size={16}/>} {...(chats ? {href:`${chats.path}?${new URLSearchParams({runtimeBindingId,chatId})}`} : {})}>Open conversation & archive</Button>
      <Tabs items={[
        {key:'contact',label:'Contact details',children:<Space direction="vertical" className="full-width"><Descriptions column={1} items={[{key:"name",label:"Name",children:label},{key:"phone",label:"Phone",children:stringValue(accessDetail.data?.phoneNumber,stringValue(contact?.phoneNumber,"—"))},{key:"id",label:"WhatsApp ID",children:chatId},{key:"saved",label:"Known to this account",children:contact?.botContact ? "Yes" : "Not in this account’s contact list"}]} /><ProviderOperationsPanel key={`${runtimeBindingId}:${chatId}`} runtimeBindingId={runtimeBindingId} chatId={chatId} target="contact" /></Space>},
        {key:'access',label:'Bot access',children:<Card title="Effective bot access"><Space direction="vertical" className="full-width"><Space wrap>{asArray(accessDetail.data?.accessPlanes).map(value => <Tag key={String(value)}>{String(value).replaceAll('_',' ')}</Tag>)}</Space>{accessDetail.error ? <Alert type="error" message={accessDetail.error}/> : null}<List size="small" header="Why this contact has access" dataSource={accessDetail.data?.sources ?? []} renderItem={source=><List.Item>{source}</List.Item>} locale={{emptyText:'No recorded grants.'}}/><Typography.Paragraph type="secondary">Effective access includes ownership, subownership, scoped roles and managed-group membership. Manual grants below change only manual access.</Typography.Paragraph><Select aria-label="Manual bot access" value={plane} onChange={setPlane} options={[{value:'group_member',label:'Group member'},{value:'group_admin',label:'Group administrator'},{value:'bot_admin',label:'Bot administrator'}]} /><Space><Button onClick={() => changeAccess(true)}>Grant manual access</Button><Button danger onClick={() => changeAccess(false)}>Revoke manual access</Button></Space>{asArray(accessDetail.data?.scopesAndRoles).map(value => {const role=asRecord(value);return <Typography.Text key={stringValue(role.scopeId)}>{stringValue(role.scopeName)} · {stringValue(role.roleName,'Inherited group access')}</Typography.Text>;})}</Space></Card>}
      ]}/>
    </Space> : <Empty description="Select a contact" />}</EntityWorkspace>} />},
    {key:'administration',label:'Bot access administration',children:<AccessPage {...props}/>}
  ]}/>;
}
