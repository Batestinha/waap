import {OperatorConsoleOperationsService} from '../src/platform/operatorConsole/operationsService';
import {notificationSourceFromAudit} from '../src/platform/operatorConsole/notificationCenterService';
import { describe,expect,it,vi } from 'vitest';
import { operatorChatIdSchema,operatorSendSchema,chatOperationSchema,operatorGroupJoinSchema } from '../src/platform/operatorConsole/whatsappOperations';
import { OutboxService } from '../src/platform/outbox/outboxService';
import { buildProviderMethodCatalog } from '../src/platform/transport/providerMethodCatalog';
import { workspacePresentation } from '../src/platform/operatorConsole/workspacePresentation';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';

const requestId='57958ee1-7f68-4406-94e9-9e4166d793ab';
describe('operator WhatsApp boundaries',() => {
  it('lists contacts with one account-scoped read and no per-contact governance lookups',async()=>{
    const contacts=Array.from({length:100},(_,index)=>({wid:`${index}@s.whatsapp.net`,displayName:`Contact ${index}`}));
    const findMany=vi.fn(async()=>contacts);
    const manager=vi.fn(()=>{throw Error('Directory listing must not resolve governance.');});
    const service=Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service,{db:{whatsAppAccountContact:{findMany}},runtimeContextFromBody:vi.fn(async()=>({whatsAppAccountId:'account-a'})),accountManagerForRuntime:manager});
    const result=await service.operatorContacts({runtimeBindingId:'runtime-a'});
    expect(result.rows).toHaveLength(100);
    expect(result.rows[0]).toMatchObject({displayName:'Contact 0',botContact:true});
    expect(findMany).toHaveBeenCalledTimes(1);
    expect(findMany).toHaveBeenCalledWith(expect.objectContaining({where:{whatsAppAccountId:'account-a',active:true}}));
    expect(manager).not.toHaveBeenCalled();
  });
  it('resolves access only for the selected contact in the selected account',async()=>{
    const detail={accessPlanes:['group_member'],sources:['Manual grant'],scopesAndRoles:[]};
    const contactAccessDetail=vi.fn(async()=>detail);
    const transport={};
    const service=Object.create(OperatorConsoleOperationsService.prototype) as OperatorConsoleOperationsService;
    Object.assign(service,{runtimeContextFromBody:vi.fn(async()=>({whatsAppAccountId:'account-b'})),accountManagerForRuntime:vi.fn(()=>({contactAccessDetail})),cachedContactTransport:vi.fn(()=>transport)});
    await expect(service.operatorContactAccessDetail({runtimeBindingId:'runtime-b',chatId:'123@s.whatsapp.net'})).resolves.toBe(detail);
    expect(contactAccessDetail).toHaveBeenCalledWith('123@s.whatsapp.net',transport);
  });
  it('rejects non-chat addresses and arbitrary provider operations',() => {
    for(const id of ['status@broadcast','user@newsletter','../../auth','a@evil','@g.us'])expect(operatorChatIdSchema.safeParse(id).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'evaluate',javascript:'danger'}).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'message',messageId:'message',action:'forward'}).success).toBe(false);
    expect(chatOperationSchema.safeParse({kind:'message',messageId:'message',action:'edit'}).success).toBe(false);
  });
  it('links send failures to their exact account and conversation',()=>{
    const notice=notificationSourceFromAudit({id:'failed-send',action:'operator_console.message.failed',createdAt:new Date(),targetJson:{runtimeBindingId:'account-a',chatId:'123@s.whatsapp.net'},metadataJson:{error:'Inspect before retrying'}} as never);
    expect(notice?.severity).toBe('warning');
    expect(notice?.actions[0]).toMatchObject({kind:'navigate',path:'/whatsapp/archive?runtimeBindingId=account-a&chatId=123%40s.whatsapp.net'});
  });
  it('accepts only explicit WhatsApp group invite joins',()=>{
    expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink:'https://chat.whatsapp.com/ABC123',confirm:true}).success).toBe(true);
    for(const inviteLink of ['https://evil.test/ABC','http://chat.whatsapp.com/ABC','https://chat.whatsapp.com/ABC/../../status'])expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink,confirm:true}).success).toBe(false);
    expect(operatorGroupJoinSchema.safeParse({runtimeBindingId:'a',inviteLink:'https://chat.whatsapp.com/ABC'}).success).toBe(false);
  });
  it('validates structured message content and uses opaque attachment IDs',() => {
    const base={runtimeBindingId:'account-a',chatId:'contact@s.whatsapp.net',requestId};
    expect(operatorSendSchema.safeParse({...base,content:{kind:'text',text:'Hello'}}).success).toBe(true);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'media',attachmentId:'../../secrets'}}).success).toBe(false);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'poll',question:'Choose',options:['Only one']}}).success).toBe(false);
    expect(operatorSendSchema.safeParse({...base,content:{kind:'location',latitude:95,longitude:0}}).success).toBe(false);
  });
  it('rejects a reused manual send key with another destination or payload before waking delivery',async () => {
    const payload={kind:'operator-message' as const,operatorPrincipalId:'owner',requestId,content:{kind:'text' as const,text:'First'}};
    const wake=vi.fn();
    const db={outboxMessage:{upsert:vi.fn(async()=>({id:'queued',chatId:'other@s.whatsapp.net',payloadJson:payload,status:'PENDING'}))}};
    const service=new OutboxService(db as never,{} as never,'account-a',{wake});
    await expect(service.enqueue({dedupeKey:'key',chatId:'contact@s.whatsapp.net',payload})).rejects.toThrow('different content');
    expect(wake).not.toHaveBeenCalled();
  });
  it('keeps the five workspaces and one account landing page while retaining all original routes',() => {
    const modules=createDefaultOperatorConsoleModules();
    const original=modules.flatMap(module => module.manifest.pages);
    const pages=modules.map(module => workspacePresentation(module.manifest)).flatMap(module => module.pages);
    expect(new Set(pages.map(page=>page.workspace?.id))).toEqual(new Set(['accounts','whatsapp','plugins','settings','operations']));
    expect(pages.filter(page=>page.defaultPage).map(page=>page.id)).toEqual(['whatsapp-accounts-providers']);
    for(const page of original)expect(pages.find(candidate=>candidate.id === page.id)?.path).toBe(page.path);
    expect(pages.some(page=>page.navParentId)).toBe(false);
  });
  it('distinguishes chat and message operations and discovers provider entity interfaces',() => {
    const web=buildProviderMethodCatalog(process.cwd()).providers.find(provider=>provider.providerId === 'web')!;
    for(const name of ['pinChat','archiveChat','Contact.block','Chat.archive','Message.react'])expect(web.methods.find(method=>method.upstreamMethod === name)?.platformMethods).toContain(name.includes('Contact') ? 'operateContact' : 'operateChat');
    expect(web.methods.find(method=>method.upstreamMethod === 'pinChat')?.platformMethods).not.toContain('pinMessage');
    expect(web.methods.find(method=>method.upstreamMethod === 'archiveChat')?.platformMethods).not.toContain('deleteChat');
  });
});
