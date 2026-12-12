import Fastify from 'fastify';
import { createDefaultOperatorConsoleModules } from '../src/platform/operatorConsole/defaultModules';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { PluginUpdates, requireReviewedUpdates } from '../src/platform/operatorConsole/pluginUpdates';
import type { StorePluginRow } from '../src/platform/operatorConsole/pluginStoreService';

const candidate = (pluginId: string, extra: Partial<StorePluginRow> = {}) => ({
  pluginId, name: pluginId, installedVersion: '1.0.0', installed: true, updateAvailable: true, installedSourceKind: 'archive', latestCompatibleVersion: '1.1.0', ...extra
}) as StorePluginRow;
function fixture() {
  const values = new Map<string, unknown>();
  const versions = new Map(['a','b','c'].map(id => [id,'1.0.0']));
  const tx = { $queryRaw: vi.fn(async () => [{ acquired: true }]) };
  const db = {
    $queryRaw: async () => [{ running: false }],
    $transaction: (work: (tx: unknown) => unknown) => work(tx),
    botSetting: {
      findMany: async () => [...values].map(([key,valueJson]) => ({key,valueJson})),
      findUnique: async ({ where }: { where: { key:string } }) => values.has(where.key) ? { valueJson:values.get(where.key) } : null,
      upsert: async ({ create }: { create: {key:string;valueJson:unknown} }) => { values.set(create.key,create.valueJson); },
      deleteMany: async ({ where }: { where: {key:string} }) => { values.delete(where.key); }
    },
    pluginInstallation: {
      findFirst: async ({where}: {where:{pluginId:string}}) => versions.has(where.pluginId)
        ? {version:versions.get(where.pluginId),sourceKind:'archive'} : null
    }
  } as unknown as PrismaClient;
  return { db, updates:new PluginUpdates(db), tx, versions };
}
describe('plugin update policy', () => {
  it('starts off, persists individual exemptions and keeps them when the master switch changes', async () => {
    const { updates,db } = fixture(), list=vi.fn(async () => [candidate('a')]);
    await updates.run('automatic',list,vi.fn());
    expect(list).not.toHaveBeenCalled();
    await updates.configure(true,'a'); await updates.configure(true,'b'); await updates.configure(false,'a');
    await updates.configure(true); await updates.configure(false);
    expect(await new PluginUpdates(db).policy()).toMatchObject({enabled:false,exemptPluginIds:['b']});
  });
  it('manual update all includes exempt plugins, reports individual failures and skips current or bundled packages', async () => {
    const {updates,versions}=fixture();
    await updates.configure(true,'a');
    const list=async()=>[candidate('a'),candidate('b'),candidate('c'),candidate('core',{installedSourceKind:'BUNDLED'}),candidate('gone',{removalPending:true})];
    const apply=vi.fn(async (id:string,version:string)=>{
      if(id==='b')throw Error('Registry checksum mismatch');
      versions.set(id,version);
    });
    const expected=await updates.preview(list);
    expect(expected.map(row=>[row.pluginId,row.exempt])).toEqual([['a',true],['b',false],['c',false]]);
    const run=await updates.run('manual',list,apply,undefined,expected);
    expect(run.items.map(r=>[r.pluginId,r.status])).toEqual([['a','updated'],['b','failed'],['c','updated']]);
    expect((await updates.policy()).lastRun).toEqual(run);
    expect((await updates.run('manual',list,apply,undefined,expected)).items.map(r=>r.status)).toEqual(['skipped','failed','skipped']);
  });
  it('rechecks automatic exemptions, including dependencies, and honors a switch-off during a batch',async()=>{
    const {updates}=fixture();await updates.configure(true);await updates.configure(true,'b');
    const applied:string[]=[];
    const run=await updates.run('automatic',async()=>['a','b','c'].map(id=>candidate(id)),async(id,version,check)=>{
      if(id==='a')await check?.('b',version);
      await updates.configure(false);
      await check?.(id,version);
      applied.push(id);
    });
    expect(applied).toEqual([]);
    expect(run.items.map(r=>r.status)).toEqual(['skipped','skipped','skipped']);
    expect(run.items[0]?.reason).toContain('b is exempt');
    expect(run.items[2]?.reason).toContain('switched off');
  });
  it('rejects a missing or stale review under the lock before starting or recording a manual run',async()=>{
    const {updates,tx}=fixture();
    const list=vi.fn(async()=>[candidate('a')]);
    const apply=vi.fn(),started=vi.fn();
    const expected=await updates.preview(list);
    for(const body of [{},{expectedUpdates:[]},{expectedUpdates:[{}]}]){
      expect(()=>requireReviewedUpdates(body)).toThrow('Refresh the console');
    }
    await expect(updates.run('manual',list,apply,started)).rejects.toMatchObject({statusCode:428});
    for(const rows of [[],[candidate('a'),candidate('b')],[candidate('a',{latestCompatibleVersion:'1.2.0'})],
      [candidate('a',{installedVersion:'1.0.1'})],[candidate('a',{removalPending:true})]]){
      list.mockResolvedValueOnce(rows);
      await expect(updates.run('manual',list,apply,started,expected)).rejects.toMatchObject({statusCode:409});
    }
    await updates.configure(true,'a');
    await expect(updates.run('manual',list,apply,started,expected)).rejects.toMatchObject({statusCode:409});
    expect(tx.$queryRaw).toHaveBeenCalled();
    expect((await updates.policy()).lastRun).toBeNull();
    expect(started).not.toHaveBeenCalled();
    expect(apply).not.toHaveBeenCalled();
  });
  it('excludes overlapping batches across consoles',async()=>{
    const {updates,tx}=fixture();tx.$queryRaw.mockResolvedValue([{acquired:false}]);
    const list=vi.fn();await expect(updates.run('manual',list,vi.fn())).rejects.toMatchObject({statusCode:409});
    expect(list).not.toHaveBeenCalled();
  });
});

it('exposes the update policy and accepts a manual batch through the plugin routes', async () => {
  const server = Fastify();
  const {updates}=fixture();
  const expectedUpdates=await updates.preview(async()=>[candidate('a')]);
  const operations = { previewPluginUpdates: vi.fn(async()=>expectedUpdates), pluginUpdatePolicy: vi.fn(async () => ({enabled: false})),
    configurePluginUpdates: vi.fn(async (input: unknown) => input),
    updateAllPlugins: vi.fn(async () => ({started:true})) };
  const plugins = createDefaultOperatorConsoleModules().find(m => m.manifest.id === 'plugins')!;
  plugins.registerRoutes(server, {operations} as never);
  try {
    expect((await server.inject({url:'/api/v1/plugins/update-policy'})).json()).toEqual({enabled:false});
    const change={pluginId:'a',exempt:true};
    expect((await server.inject({method:'POST',url:'/api/v1/plugins/update-policy',payload:change})).json()).toEqual(change);
    expect((await server.inject({url:'/api/v1/plugins/update-all'})).json()).toEqual(expectedUpdates);
    const run=await server.inject({method:'POST',url:'/api/v1/plugins/update-all',payload:{expectedUpdates}});
    expect(operations.updateAllPlugins).toHaveBeenCalledWith({expectedUpdates});
    expect(run.statusCode).toBe(202);
    expect(run.json()).toEqual({started:true});
  } finally { await server.close(); }
});
