import { saveRoster } from '../src/platform/governance/crews/crewStore';
import { parseCrewDocument } from '../src/platform/governance/crews/crewRegistry';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { StatisticsService } from '../src/platform/statistics/service';

const url=process.env.WABP_STATISTICS_TEST_DATABASE_URL;
if (url && new URL(url).pathname !== '/wabp_statistics_test') throw Error('Use an isolated wabp_statistics_test database');
const db=new PrismaClient({datasourceUrl:url ?? 'postgresql://unused@127.0.0.1:1/wabp_statistics_test'});
const service=new StatisticsService(db);
const targetKey='whatsappWeb.compatibility.targets.v1';
const room='stats-live@g.us', fixtureRoom='stats-check@g.us';
const crew='statistics-test-crew';
const accounts=['employer','worker','test'];
const binding=(name:string)=>'statistics-'+name;
const session=(name:string)=>'session-'+binding(name);
const group=(b:string,id:string,name:string)=>db.groupRegistry.create({data:{runtimeBindingId:binding(b),chatId:id,displayName:name}});
const saveCrews=(workers:string[])=>db.$transaction(tx=>saveRoster(tx,parseCrewDocument({
  crews:[{id:crew,employerBindingId:binding('employer'),workers:workers.map(w=>({bindingId:binding(w)}))}]
})));
const report=(view:string,traffic='production')=>service.report({view,traffic,...(view==='account'?{runtimeBindingId:binding('employer')}:view==='crew'?{crewId:crew}:{})},true);
async function drain() {
  while ((await db.$queryRaw<{n:number}[]>`SELECT wabp_stats_rollup(2) n`)[0]!.n) { /* exercise committed page boundaries */ }
}
async function message(bot:string,chat:string,key:string,at=new Date(),sender='regular') {
  await db.waMessage.create({data:{runtimeBindingId:binding(bot),chatId:chat,authorWid:sender,waMsgId:'false_'+chat+'_'+key,messageType:'chat',timestamp:at}});
}
async function outgoing(bot:string,key:string,traffic?:string) {
  return db.outboxMessage.create({data:{runtimeBindingId:binding(bot),dedupeKey:key,chatId:'recipient',
    payloadJson:{kind:'text',text:'unused',...(traffic?{statisticsTraffic:traffic}:{})}}});
}

describe.skipIf(!url)('statistics on a migrated PostgreSQL instance',()=>{
  beforeAll(async()=>{
    await db.$executeRawUnsafe('TRUNCATE "StatisticHour","StatisticSeen","StatisticInput","StatisticImport"');
    await db.botSetting.deleteMany({where:{key:targetKey}});
    await db.$transaction(tx=>saveRoster(tx,{version:1,crews:[]}));
    await db.bot.deleteMany({where:{whatsAppAccountId:{in:accounts.map(binding)}}});
    await db.waMessage.deleteMany({where:{runtimeBindingId:{in:accounts.map(binding)}}});
    await db.runtimeBinding.deleteMany({where:{id:{in:accounts.map(binding)}}});
    await db.outboxMessage.deleteMany({where:{runtimeBindingId:{in:accounts.map(binding)}}});
    await db.whatsAppAccount.deleteMany({where:{id:{in:accounts.map(binding)}}});
    for (const a of accounts) {
      await db.whatsAppAccount.create({data:{id:binding(a),displayName:a,wid:a+'@s.whatsapp.net'}});
      await db.whatsAppSession.create({data:{id:session(a),whatsAppAccountId:binding(a),localAuthPath:'unused'}});
      await db.runtimeBinding.create({data:{id:binding(a),whatsAppAccountId:binding(a),whatsAppSessionId:session(a)}});
      await db.bot.create({data:{name:a,whatsAppAccountId:binding(a)}});
    }
    await group('employer',room,'Live room'); await group('test',fixtureRoom,'QA room');
    await saveCrews(['worker','test']);
    await db.botSetting.create({data:{key:targetKey,valueJson:[{sessionId:session('test'),label:'QA',designated:true,groupName:'QA room'}]}});
  });
  afterAll(()=>db.$disconnect());
  it('keeps production totals identical after fixture activity on shared infrastructure',async()=>{
    await message('employer',room,'shared');
    await message('worker',room,'shared');
    const original=await outgoing('employer','ordinary');
    await db.outboxMessage.update({where:{id:original.id},data:{status:'SENT',sentAt:new Date(),lastError:'Handed to crew worker statistics-worker'}});
    const child=await outgoing('worker','ordinary:crew');
    await db.outboxMessage.update({where:{id:child.id},data:{status:'SENT',sentAt:new Date()}});
    await drain();
    const views=['account','crew','all'];
    const baseline=await Promise.all(views.map(v=>report(v)));
    expect(baseline[2]?.totals).toMatchObject({messages:1,handoffs:1,sent:1});
    expect(baseline[0]?.totals.messages).toBe(1);

    await db.groupRegistry.updateMany({where:{chatId:fixtureRoom},data:{displayName:'Renamed QA'}});
    await message('employer',fixtureRoom,'fixture-chat');
    await message('employer',room,'fixture-sender',new Date(),'test@s.whatsapp.net');
    await message('test',room,'only-fixture-bot');
    const qa=await outgoing('worker','fixture-work','fixture');
    await db.outboxMessage.update({where:{id:qa.id},data:{status:'FAILED',lastError:'test'}});
    await db.$queryRaw`SELECT 1 FROM wabp_stats_emit(${binding('employer')},'',NULL,clock_timestamp()::timestamp,'jobs.retry','probe-1','contacts.refresh',0::bigint,'fixture')`;
    await drain();
    for (const [i,v] of views.entries()) {
      const after=await report(v);
      expect(after.totals).toEqual(baseline[i]!.totals);
      expect(after.commands).toEqual(baseline[i]!.commands);
    }
    expect((await report('crew','fixture')).totals).toMatchObject({messages:3,failed:1,'jobs.retry':1});
    await expect(service.report({view:'all'},false)).rejects.toMatchObject({statusCode:403});
  });

  it('classifies by the own mark and the community root at the time of each observation', async () => {
    const root = 'stats-root@g.us', child = 'stats-child@g.us';
    const unit = await db.unit.create({data:{kind:'COMMUNITY',name:'Statistics fixture',rootChatId:root}});
    await db.unitChat.create({data:{unitId:unit.id, chatId:child, origin:'GOVERNOR_ADOPTED'}});
    const mark = async (id:string, fixture:boolean) => db.botSetting.upsert({where:{key:'chat.fixture/' + id},
      create:{key:'chat.fixture/' + id,valueJson:{fixture}}, update:{valueJson:{fixture}}});
    const category = async (at:Date) => (await db.$queryRaw<{value:string}[]>`SELECT wabp_stats_traffic(${binding('employer')},
      ${child},NULL,${at}::timestamp) AS value`)[0]!.value;
    const time = async () => (await db.$queryRaw<{at:Date}[]>`SELECT date_trunc('milliseconds',clock_timestamp()) AT TIME ZONE 'UTC' AS at`)[0]!.at;
    await mark(root,true);
    await db.$queryRaw`SELECT 1 FROM pg_sleep(0.005)`;
    const inherited = await time();
    expect(await category(inherited)).toBe('fixture');
    await mark(child,false);
    await db.$queryRaw`SELECT 1 FROM pg_sleep(0.005)`;
    expect(await category(await time())).toBe('production');
    expect(await category(inherited)).toBe('fixture');
    await db.botSetting.delete({where:{key:'chat.fixture/' + child}});
    await db.$queryRaw`SELECT 1 FROM pg_sleep(0.005)`;
    expect(await category(await time())).toBe('fixture');
    await db.unitChat.delete({where:{chatId:child}});
    await db.$queryRaw`SELECT 1 FROM pg_sleep(0.005)`;
    expect(await category(await time())).toBe('production');
    expect(await category(inherited)).toBe('fixture');
  });

  it('keeps unresolved groups out of production and pins the chosen room across renames', async () => {
    const first = 'fixture-a@g.us', second = 'fixture-b@g.us';
    await group('test', first, 'Ambiguous QA');
    await group('test', second, 'Ambiguous QA');
    const target = { sessionId: session('test'), label: 'QA', designated: true, groupName: 'Ambiguous QA' };
    const update = (extra = {}) => db.botSetting.update({ where: { key: targetKey }, data: { valueJson: [{ ...target, ...extra }] } });
    await update();
    const category = async (chat: string, sender = '') => (await db.$queryRaw<{ category: string }[]>`
      SELECT wabp_stats_traffic(${binding('employer')},${chat},${sender},clock_timestamp()::timestamp) AS category`)[0]!.category;
    expect(await category(first)).toBe('unclassified');
    expect(await category(second)).toBe('unclassified');
    expect(await category(room)).toBe('production');
    expect(await category(room, 'test:4@c.us')).toBe('fixture');
    const identity = await db.waIdentity.upsert({ where: { wid: 'test@c.us' }, update: {}, create: { wid: 'test@c.us' } });
    await db.waIdentityAlias.upsert({ where: { wid: 'statistics-test@lid' }, update: {}, create: { identityId: identity.id, wid: 'statistics-test@lid' } });
    expect(await category(room, 'statistics-test:9@lid')).toBe('fixture');
    await update({ groupChatId: second });
    expect(await category(first)).toBe('production');
    expect(await category(second)).toBe('fixture');
    await db.groupRegistry.updateMany({ where: { chatId: second }, data: { displayName: 'New name' } });
    await update();
    expect(await category(second)).toBe('fixture');
  });

  it('preserves a fixture session at event time after an account is relinked', async () => {
    const [before] = await db.$queryRaw<{ at: Date }[]>`SELECT clock_timestamp()::timestamp(3) AS at`;
    const newSession = session('replacement');
    await db.whatsAppSession.create({ data: { id: newSession, whatsAppAccountId: binding('test'), localAuthPath: 'unused' } });
    await db.runtimeBinding.update({ where: { id: binding('test') }, data: { whatsAppSessionId: newSession } });
    const [after] = await db.$queryRaw<{ previous: string; current: string }[]>`SELECT
      wabp_stats_traffic(${binding('test')},'',NULL,${before!.at}::timestamp) AS previous,
      wabp_stats_traffic(${binding('test')},'',NULL,clock_timestamp()::timestamp) AS current`;
    expect(after).toEqual({ previous: 'fixture', current: 'production' });
  });

  it('uses event-time membership and an idempotent backfill checkpoint',async()=>{
    const historical=new Date(Date.now()-14*86_400_000);
    await message('worker',room,'unknown-history',historical);
    await db.statisticImport.create({data:{binding:binding('worker'),kind:'messages',cursorAt:new Date(historical.getTime()-1000),cutoff:new Date()}});
    await db.$queryRaw`SELECT wabp_stats_import_page(1)`;
    while ((await db.$queryRaw<{n:number}[]>`SELECT wabp_stats_import_page(1) n`)[0]!.n) { /* resume */ }
    await drain();
    const historicalReport=await service.report({view:'all',range:'30d',traffic:'unclassified'},true);
    expect(historicalReport.totals.messages).toBe(1);
    const before=(await report('crew')).totals.messages;
    await saveCrews(['test']);
    await message('worker',room,'after-removal');
    await drain();
    expect((await report('crew')).totals.messages).toBe(before);
    expect((await report('all')).totals.messages).toBe((before??0)+1);
    await db.$transaction(tx=>saveRoster(tx,{version:1,crews:[]}));
    const former = await report('crew');
    expect(former.totals.messages).toBe(before);
    expect(former.crews.find(c => c.id === crew)?.label).toContain('(former)');
  });
});
