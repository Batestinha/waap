// Run with tsx against a disposable migrated WABP database. This fixture owns only its UUIDs.
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { PrismaClient } from '@prisma/client';
import { CompanionRoutes } from '../../src/platform/operatorConsole/companionRoutes';
import { IdentityChannel } from '../../src/platform/operatorConsole/primaryDeviceIdentities';
import { adoptCompanion, companionRoutingRequired, reserveCompanion } from '../../src/platform/whatsapp/companion';

const url = process.env.WABP_TEST_COMPANION_PRISMA_URL;
test('reserve concurrently, authenticate an adoption, publish policy, reject stale route reports', { skip: !url }, async t => {
  const db = new PrismaClient({ datasourceUrl: url! });
  const dir = await mkdtemp(path.join(tmpdir(), 'wabp-companion-policy-'));
  const id = randomUUID();
  const accounts = [id+'-alpha', id+'-beta'];
  const sessionId = id+'-session';
  t.after(async () => {
    try {
      await db.whatsAppSession.deleteMany({ where: { id: sessionId } });
      await db.whatsAppAccount.deleteMany({ where: { id: { in: accounts } } });
    } finally { await db.$disconnect(); await rm(dir, { recursive:true, force:true }); }
  });
  await db.whatsAppAccount.createMany({ data: accounts.map(id => ({ id })) });
  await db.whatsAppSession.create({ data:{id:sessionId, localAuthPath:'/app/data/wwebjs_auth/sessions/'+sessionId} });
  const [a, again, b] = await Promise.all([
    reserveCompanion(db, accounts[0]!, sessionId), reserveCompanion(db, accounts[0]!, sessionId),
    reserveCompanion(db,null,sessionId,'+1 999 000 1234')
  ]);
  assert.equal(a.slot, again.slot);
  assert.notEqual(a.slot,b.slot);
  assert.notEqual(a.routeKey,b.routeKey);
  assert.equal(b.targetNumber,'19990001234');
  await assert.rejects(adoptCompanion(db,sessionId,accounts[1]!,'19990000000'), /authenticated phone/);
  await assert.rejects(adoptCompanion(db,sessionId,accounts[0]!,'19990001234'), /already has a companion/);
  await adoptCompanion(db,sessionId,accounts[1]!,'19990001234');
  const bound = await reserveCompanion(db,accounts[1]!,sessionId);
  assert.equal(bound.routeKey,b.routeKey);
  assert.equal(bound.slot,b.slot);
  assert.equal(bound.sessionId,null);
  assert.equal((await db.whatsAppSession.findUniqueOrThrow({where:{id:sessionId}})).whatsAppAccountId,accounts[1]);
  const channel = new IdentityChannel(dir);
  const routes = new CompanionRoutes(db,channel);
  await routes.setManual(accounts[1]!, sessionId, {exit:'host'});
  const policyFile = path.join(dir,'companion-policy.json');
  const policy = JSON.parse(await readFile(policyFile,'utf8'));
  const entry = policy.accounts.find((r:{slot:number}) => r.slot === b.slot);
  assert.equal(entry.number, '19990001234');
  assert.equal(entry.manual, 'host');
  assert.deepEqual(entry.profiles, ['/app/data/wwebjs_auth/sessions/'+sessionId+'/operator-console-browser']);
  const report = {format:1, at:new Date().toISOString(), revision:policy.revision,
    accounts:{[b.slot]:{route:'host',source:'manual',state:'ready',detail:'External phone unverified.'}}};
  const status = path.join(dir,'companion-status.json');
  await writeFile(status,JSON.stringify(report));
  assert.equal((await routes.view(accounts[1]!,sessionId))?.state,'ready');
  await writeFile(status,JSON.stringify({...report, at:new Date(0).toISOString()}));
  assert.equal((await routes.view(accounts[1]!,sessionId))?.state,'unknown');
  await writeFile(status,JSON.stringify({...report, revision:'0'}));
  assert.equal((await routes.view(accounts[1]!,sessionId))?.state,'unknown');
  assert.equal(companionRoutingRequired(b.slot,'slots:'+b.slot),true);
  assert.equal(companionRoutingRequired(a.slot,'slots:'+b.slot),false);
  assert.throws(() => companionRoutingRequired(a.slot,'slots:65536'));
});
