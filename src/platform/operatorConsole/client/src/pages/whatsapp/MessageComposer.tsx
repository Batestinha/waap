import { sessionDrafts } from '../../app/sessionDrafts';
import { useEffect, useRef, useState, type ReactElement } from 'react';
import { Alert, App, Button, Card, Checkbox, Collapse, Form, Input, InputNumber, Select, Space, Tag, Typography } from 'antd';
import { Mic, Square, Send, Upload } from 'lucide-react';
import { api, errorMessage, withQueryParams } from '../../api/client';
import { asArray, asRecord, stringValue } from '../../components/value';
import { StringListInput } from '../../components/SchemaForm';
import { useOperatorDraftActivity } from '../../app/editActivity';

interface Capability {mentionOptions:Array<{value:string;label:string}>;refreshIntervalMs:number;canSend:boolean;messageKinds:string[];chatActions:boolean;contactActions:boolean}
interface Attachment {id:string;filename:string;mimeType:string;sizeBytes:number}
interface Delivery {id:string;status:string;lastError:string|null;providerMessageId:string|null}
const LABELS:Record<string,string> = {text:'Text',media:'Photo, video or audio',document:'Document',sticker:'Sticker', 'sticker-pack':'Sticker pack',poll:'Poll',location:'Location',contacts:'Contact cards'};

export function MessageComposer(props:{runtimeBindingId:string;chatId:string;label?:string;onQueued?:()=>void;compact?:boolean}):ReactElement {
  const {message} = App.useApp();
  const key = `${props.runtimeBindingId}:${props.chatId}`;
  const [kind,setKind] = useState('text');
  const [replyTo,setReplyTo] = useState<string|undefined>();
  const [messageOptions,setMessageOptions] = useState<Array<{value:string;label:string}>>([]);
  const [text,setText] = useState('');
  const [mentions,setMentions]=useState<string[]>([]);
  const [mentionAll,setMentionAll]=useState(false);
  const [multipleAnswers,setMultipleAnswers]=useState(false);
  const [packAttachments,setPackAttachments]=useState<Attachment[]>([]);
  const [cardName,setCardName]=useState('');
  const [cardPhone,setCardPhone]=useState('');
  const [gif,setGif]=useState(false);
  const [options,setOptions] = useState<string[]>([]);
  const [latitude,setLatitude] = useState<number|null>(null);
  const [longitude,setLongitude] = useState<number|null>(null);
  const [voice,setVoice] = useState(false);
  const [viewOnce,setViewOnce] = useState(false);
  const [attachment,setAttachment] = useState<Attachment|null>(null);
  const [busy,setBusy] = useState(false);
  const [failure,setFailure] = useState('');
  const [capability,setCapability] = useState<Capability|null>(null);
  const [delivery,setDelivery] = useState<Delivery[]>([]);
  const [recording,setRecording] = useState(false);
  const recorder = useRef<MediaRecorder|null>(null);
  const fileInput = useRef<HTMLInputElement>(null);
  const request = useRef<{body:string;id:string}|null>(null);
  const activeKey = useRef(key);activeKey.current = key;

  const draftSnapshot=useRef({kind,replyTo,text,mentions,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment});
  draftSnapshot.current={kind,replyTo,text,mentions,mentionAll,multipleAnswers,packAttachments,options,latitude,longitude,voice,viewOnce,gif,attachment};
  useEffect(()=>{const generation=sessionDrafts.generation();return ()=>sessionDrafts.save(key,draftSnapshot.current,generation);},[key]);
  useOperatorDraftActivity({focused:false,dirty:Boolean(text || attachment),saving:busy});
  useEffect(() => {
    setRecording(false);if(recorder.current?.state === 'recording')recorder.current.stop();recorder.current?.stream.getTracks().forEach(track=>track.stop());setPackAttachments([]);setMentions([]);setMentionAll(false);setVoice(false);setViewOnce(false);setGif(false);setCardName('');setCardPhone('');setMessageOptions([]);setKind('text');setReplyTo(undefined);setText(sessionDrafts.get(key));setAttachment(null);setOptions([]);setFailure('');setCapability(null);setDelivery([]);request.current=null;
    const saved=sessionDrafts.read<typeof draftSnapshot.current>(key);
    if(saved){setKind(saved.kind);setReplyTo(saved.replyTo);setText(saved.text);setMentions(saved.mentions);setMentionAll(saved.mentionAll);setMultipleAnswers(saved.multipleAnswers);setPackAttachments(saved.packAttachments);setOptions(saved.options);setLatitude(saved.latitude);setLongitude(saved.longitude);setVoice(saved.voice);setViewOnce(saved.viewOnce);setGif(saved.gif);setAttachment(saved.attachment);}
    const controller = new AbortController();
    let timer:number|undefined;
    void api<Capability>(withQueryParams('/api/v1/whatsapp/capabilities',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId}),{signal:controller.signal}).then(value => {setCapability(value);if(value.refreshIntervalMs > 0)timer=window.setInterval(() => {if(document.visibilityState === 'visible')void load();},value.refreshIntervalMs);}).catch(error => {if(!controller.signal.aborted)setFailure(errorMessage(error));});
    void api<{items:unknown[]}>(withQueryParams('/api/v1/chat/archive/messages',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,pageSize:100}),{signal:controller.signal}).then(data => setMessageOptions(asArray(data.items).map(asRecord).map(row => ({value:stringValue(row.waMsgId),label:`${stringValue(row.bodyPreview,stringValue(row.messageType,'Message'))} · ${stringValue(row.timestamp)}`})))).catch(() => {});
    const load = () => api<Delivery[]>(withQueryParams('/api/v1/whatsapp/delivery',{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId}),{signal:controller.signal}).then(rows => {if(!controller.signal.aborted)setDelivery(rows);}).catch(() => {});
    void load();
    return () => {controller.abort();window.clearInterval(timer);};
  },[key]);
  const updateText = (value:string) => {setText(value);sessionDrafts.set(key,value);};
  const upload = async (file:File,recorded=false) => {
    const startedKey=key;setBusy(true);setFailure('');if(kind !== 'sticker-pack')setAttachment(null);
    try {
      const stored=await api<Attachment>(withQueryParams('/api/v1/whatsapp/attachments',{runtimeBindingId:props.runtimeBindingId,filename:file.name,mimeType:(file.type || 'application/octet-stream').split(';')[0] ?? 'application/octet-stream',...(recorded ? {voice:'true'} : {}),...(['sticker','sticker-pack'].includes(kind) ? {sticker:'true'} : {})}),{method:'POST',headers:{'content-type':'application/octet-stream'},body:file});
      if(activeKey.current === startedKey){if(kind === 'sticker-pack')setPackAttachments(current=>[...current,stored]);else setAttachment(stored);setVoice(recorded);}
    } catch(error) {if(activeKey.current === startedKey)setFailure(errorMessage(error));} finally {setBusy(false);}
  };
  useEffect(() => () => { activeKey.current='';if(recorder.current?.state === 'recording')recorder.current.stop();recorder.current?.stream.getTracks().forEach(track => track.stop()); },[]);
  const record = async () => {
    if(recording){recorder.current?.stop();return;}
    try {
      const startedKey=key;
      const stream=await navigator.mediaDevices.getUserMedia({audio:true});
      if(activeKey.current !== startedKey){stream.getTracks().forEach(track=>track.stop());return;}
      const capture=new MediaRecorder(stream);recorder.current=capture;
      const chunks:BlobPart[]=[];
      capture.ondataavailable=event => {if(event.data.size)chunks.push(event.data);};
      capture.onstop=() => {stream.getTracks().forEach(track => track.stop());setRecording(false);if(activeKey.current === startedKey)void upload(new File(chunks,'voice-recording',{type:capture.mimeType}),true);};
      capture.start();setRecording(true);setKind('media');
    } catch(error) {setFailure(errorMessage(error));}
  };
  const submit = async () => {
    const startedKey=key;
    const content = kind === 'text' ? {kind,text,mentionedWids:mentions,mentionAll,...(replyTo ? {quotedMessageId:replyTo} : {})} : ['media','document','sticker'].includes(kind) ? {kind,attachmentId:attachment?.id,voice,viewOnce,gif,...(replyTo ? {quotedMessageId:replyTo} : {}),...(kind !== 'sticker' && text ? {caption:text} : {})}
      : kind === 'sticker-pack' ? {kind,name:text,attachmentIds:packAttachments.map(item=>item.id)} : kind === 'poll' ? {kind,question:text,options,allowMultipleAnswers:multipleAnswers} : kind === 'location' ? {kind,latitude,longitude,name:text} : {kind,vcards:options};
    const fingerprint=JSON.stringify({key,content});
    if(request.current?.body !== fingerprint)request.current={body:fingerprint,id:crypto.randomUUID()};
    setBusy(true);setFailure('');
    try {
      await api('/api/v1/whatsapp/messages',{method:'POST',bodyJson:{runtimeBindingId:props.runtimeBindingId,chatId:props.chatId,requestId:request.current.id,content}});
      if(activeKey.current === startedKey){updateText('');setReplyTo(undefined);setAttachment(null);setPackAttachments([]);setMentions([]);setMentionAll(false);setVoice(false);setViewOnce(false);setGif(false);setOptions([]);request.current=null;props.onQueued?.();message.success('Message queued. Delivery status appears below.');}
    } catch(error) {if(activeKey.current === startedKey)setFailure(errorMessage(error));} finally {setBusy(false);}
  };
  const fileKind=['media','document','sticker','sticker-pack'].includes(kind);
  return <Card className={`message-composer${props.compact ? " compact-composer" : ""}`} title={props.compact ? undefined : `Message ${props.label ?? props.chatId}`}>
    <Space direction="vertical" className="full-width" size="middle">
      {!props.compact ? <Typography.Text type="secondary">Send as the selected WhatsApp account.</Typography.Text> : null}
      {failure ? <Alert showIcon type="error" message={failure} /> : null}
      {capability && !capability.canSend ? <Alert showIcon type="warning" message="This account cannot send to this conversation." /> : null}
      {kind !== 'sticker' && kind !== 'contacts' ? <Input.TextArea aria-label={kind === 'poll' ? 'Poll question' : kind === 'sticker-pack' ? 'Sticker pack name' : 'Message'} placeholder={kind === 'sticker-pack' ? 'Sticker pack name' : kind === 'poll' ? 'Ask a question' : kind === 'location' ? 'Location name' : 'Write a message or caption'} autoSize={{minRows:2,maxRows:8}} value={text} onChange={event => updateText(event.target.value)} /> : null}
      {fileKind ? <Space wrap><input hidden ref={fileInput} type="file" multiple={kind === 'sticker-pack'} accept={['sticker','sticker-pack'].includes(kind) ? 'image/*' : undefined} onChange={event => {const files=Array.from(event.target.files ?? []);void (async()=>{for(const file of files.slice(0,kind === 'sticker-pack' ? Math.max(0,60-packAttachments.length) : 1))await upload(file);})();event.target.value='';}} />{packAttachments.map(item=><Tag key={item.id} closable onClose={()=>setPackAttachments(current=>current.filter(value=>value.id!==item.id))}>{item.filename}</Tag>)}<Button icon={<Upload size={16} />} loading={busy} onClick={() => fileInput.current?.click()}>Attach file</Button>{attachment ? <Tag closable onClose={() => setAttachment(null)}>{attachment.filename} · {Math.ceil(attachment.sizeBytes/1024)} KiB</Tag> : null}</Space> : null}
      {kind === 'media' && attachment ? <Space wrap>{attachment.mimeType.startsWith('video/') ? <Checkbox checked={gif} onChange={event=>setGif(event.target.checked)}>Send as GIF</Checkbox> : null}{attachment.mimeType === 'audio/ogg' ? <Checkbox checked={voice} onChange={event => setVoice(event.target.checked)}>Voice note (OGG/Opus)</Checkbox> : null}{/^(image|video)\//.test(attachment.mimeType) ? <Checkbox checked={viewOnce} onChange={event => setViewOnce(event.target.checked)}>View once</Checkbox> : null}</Space> : null}
      {kind === 'poll' ? <><StringListInput value={options} onChange={setOptions} placeholder="Poll option"/><Checkbox checked={multipleAnswers} onChange={event=>setMultipleAnswers(event.target.checked)}>Allow multiple answers</Checkbox></> : null}
      {kind === 'contacts' ? <Space direction="vertical" className="full-width"><Input aria-label="Contact card name" placeholder="Contact name" value={cardName} onChange={event=>setCardName(event.target.value)}/><Input aria-label="Contact card phone" placeholder="Phone number with country code" value={cardPhone} onChange={event=>setCardPhone(event.target.value)}/><Button disabled={!cardName.trim() || !cardPhone.replace(/\D/g,'')} onClick={()=>{setOptions(current=>[...current,`BEGIN:VCARD\nVERSION:3.0\nFN:${cardName.replace(/[\r\n;:\\]/g,' ')}\nTEL;TYPE=CELL:+${cardPhone.replace(/\D/g,'')}\nEND:VCARD`]);setCardName('');setCardPhone('');}}>Add contact card</Button>{options.map((card,index)=><Tag key={index} closable onClose={()=>setOptions(current=>current.filter((_,at)=>at!==index))}>{card.split('\n').find(line=>line.startsWith('FN:'))?.slice(3) ?? 'Contact'}</Tag>)}</Space> : null}
      {kind === 'location' ? <Space wrap><Form.Item label="Latitude"><InputNumber aria-label="Latitude" min={-90} max={90} value={latitude} onChange={setLatitude} /></Form.Item><Form.Item label="Longitude"><InputNumber aria-label="Longitude" min={-180} max={180} value={longitude} onChange={setLongitude} /></Form.Item></Space> : null}
      <Collapse ghost size="small" items={[{key:'options',label:replyTo ? 'Reply and message options · reply selected' : 'Attachments, replies and message options',children:<Space direction="vertical" className="full-width">
      <Select aria-label="Reply to message" showSearch optionFilterProp="label" allowClear placeholder="Reply to a message (optional)" options={messageOptions} value={replyTo} onChange={setReplyTo} style={{width:'100%'}} />
      <Select aria-label="Message type" value={kind} onChange={value => {setKind(value);setAttachment(null);setPackAttachments([]);setOptions([]);setVoice(false);setViewOnce(false);setGif(false);}} options={(capability?.messageKinds ?? ['text']).map(value => ({value,label:LABELS[value] ?? value}))} style={{minWidth:220}} />
      {kind === 'text' && capability?.mentionOptions?.length ? <><StringListInput value={mentions} options={capability.mentionOptions} mode="multiple" placeholder="Mention group members" onChange={next=>{const added=next.filter(id=>!mentions.includes(id));setMentions(next);if(added.length)updateText(`${text}${text ? ' ' : ''}${added.map(id=>`@${id.split('@')[0]}`).join(' ')}`);}}/><Checkbox checked={mentionAll} onChange={event=>setMentionAll(event.target.checked)}>Mention all group members</Checkbox></> : null}
      </Space>}]} />
      <Space wrap>{typeof MediaRecorder !== 'undefined' ? <Button icon={recording ? <Square size={16}/> : <Mic size={16}/>} disabled={busy} onClick={() => void record()}>{recording ? 'Stop recording' : 'Record voice note'}</Button> : null}<Button type="primary" icon={<Send size={16} />} loading={busy} disabled={!capability?.canSend || (fileKind && (kind === 'sticker-pack' ? !packAttachments.length : !attachment)) || (kind === 'text' && !text.trim())} onClick={() => void submit()}>Send</Button></Space>
      {delivery.length ? <section aria-label="Recent message delivery">{delivery.slice(0,5).map(row => <div key={row.id}><Tag color={row.status === 'FAILED' ? 'red' : row.status === 'SENT' ? 'green' : 'blue'}>{row.status === 'SENT' ? 'Accepted by WhatsApp' : row.status === 'FAILED' ? 'Send failed · inspect before retrying' : 'Queued / sending'}</Tag>{row.lastError ? <Typography.Text type="danger">{row.lastError}</Typography.Text> : null}</div>)}</section> : null}
    </Space>
  </Card>;
}
