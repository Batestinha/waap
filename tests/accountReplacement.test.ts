import { mkdtemp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { adoptPluginDatabases, moveScopeJobs, planPluginDataAdoption, planScopeJobs, restorePluginDatabaseBackup } from '../src/platform/governance/scopes/accountReplacement';

type Job = { id?: string; name: string; data: { type: string; payload: Record<string, unknown> }; opts: Record<string, unknown>; timestamp: number; delay: number; remove: ReturnType<typeof vi.fn> };
function queue(jobs: Record<string, Job[]> = {}) {
  const added: Array<{ name: string; data: unknown; opts: Record<string, unknown> }> = [];
  return {
    added,
    getJobs: vi.fn(async (states: string[]) => states.flatMap((state) => jobs[state] ?? [])),
    add: vi.fn(async (name: string, data: unknown, opts: Record<string, unknown>) => { added.push({ name, data, opts }); return {}; })
  };
}
const job = (id: string, payload: Record<string, unknown>, extra: Partial<Job> = {}): Job => ({
  id, name: 'plugin.job', data: { type: 'plugin.job', payload }, opts: { attempts: 3, jobId: id, delay: 60_000 }, timestamp: 1_000, delay: 60_000,
  remove: vi.fn(async () => undefined), ...extra
});

describe('scope job move', () => {
  it("moves only the scope's queued plugin jobs, keeping ids and the remaining delay, with groups remapped", async () => {
    const mine = job('event:remind:1', { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-a', groupId: 'group-a1',
      commandConversation: { id: 'c1', runtimeBindingId: 'bot-a' } });
    const other = job('other', { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-b' });
    const host = { ...job('host', { scopeId: 'scope-a' }), name: 'contacts.refresh' };
    const source = queue({ delayed: [mine, other, host] });
    const target = queue();
    await expect(planScopeJobs(source as never, ['scope-a'])).resolves.toEqual({ movable: 1, active: 0, byPlugin: { 'vendor.events': 1 }, byType: { 'vendor.events:remind': 1 } });
    await expect(moveScopeJobs({ source: source as never, target: target as never, scopeIds: ['scope-a'], groupMap: new Map([['group-a1', 'group-b1']]), now: new Date(31_000) }))
      .resolves.toEqual({ moved: 1, skipped: 0, dropped: [], renumbered: [] });
    expect(target.added).toEqual([{ name: 'plugin.job', data: { type: 'plugin.job', payload: { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-a', groupId: 'group-b1' } },
      opts: { attempts: 3, jobId: 'event:remind:1', delay: 30_000 } }]);
    expect(mine.remove).toHaveBeenCalledOnce();
    expect(other.remove).not.toHaveBeenCalled();
    expect(host.remove).not.toHaveBeenCalled();
  });

  it('drops the job types the operator names instead of moving them', async () => {
    const welcome = job('catch-up', { pluginId: 'vendor.welcome', jobName: 'catch-up.batch', scopeId: 'scope-a' });
    const remind = job('remind', { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-a' });
    const source = queue({ delayed: [welcome, remind] });
    const target = queue();
    await expect(moveScopeJobs({ source: source as never, target: target as never, scopeIds: ['scope-a'], groupMap: new Map(),
      drop: new Set(['vendor.welcome:catch-up.batch']) })).resolves.toEqual({ moved: 1, skipped: 0, dropped: [{ id: 'catch-up', type: 'vendor.welcome:catch-up.batch' }], renumbered: [] });
    expect(welcome.remove).toHaveBeenCalledOnce();
    expect(target.added.map((row) => (row.opts as { jobId: string }).jobId)).toEqual(['remind']);
  });

  it('gives a job the queue named itself a new id on the target', async () => {
    const numbered = job('1550931', { pluginId: 'vendor.welcome', jobName: 'scope.help.changed', scopeId: 'scope-a' },
      { opts: { attempts: 3, delay: 60_000 } });
    const source = queue({ delayed: [numbered] });
    const target = queue();
    target.add.mockImplementationOnce(async (name: string, data: unknown, opts: Record<string, unknown>) => { target.added.push({ name, data, opts }); return { id: '1202' }; });
    await expect(moveScopeJobs({ source: source as never, target: target as never, scopeIds: ['scope-a'], groupMap: new Map() }))
      .resolves.toEqual({ moved: 1, skipped: 0, dropped: [], renumbered: [{ from: '1550931', to: '1202' }] });
    expect(target.added[0]?.opts).not.toHaveProperty('jobId');
  });

  it('refuses while a job of the scope is running on the source', async () => {
    const source = queue({ active: [job('busy', { scopeId: 'scope-a' })] });
    await expect(moveScopeJobs({ source: source as never, target: queue() as never, scopeIds: ['scope-a'], groupMap: new Map() })).rejects.toThrow('running on the source');
  });
});

describe('plugin data adoption', () => {
  const ledger = (rows: Array<{ account: string; pluginId: string; toDataVersion: string }>) => vi.fn(async ({ where }: { where: { whatsAppAccountId: string } }) =>
    rows.filter((row) => row.account === where.whatsAppAccountId).map(({ pluginId, toDataVersion }) => ({ pluginId, toDataVersion })));
  const dbWith = (input: { running?: string[]; ledger?: Array<{ account: string; pluginId: string; toDataVersion: string }>; installed?: unknown[] } = {}) => ({
    runtimeBinding: { findMany: vi.fn(async () => [{ id: 'bot-a', desiredRunning: (input.running ?? []).includes('bot-a') }, { id: 'bot-b', desiredRunning: (input.running ?? []).includes('bot-b') }]) },
    pluginDataMigration: { findMany: ledger(input.ledger ?? []) },
    pluginInstallation: { findMany: vi.fn(async () => input.installed ?? []) }
  });
  const stopped = dbWith();

  it("counts scope rows, sets the target's data aside and copies the source's in", async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'adopt-'));
    const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void } };
    await mkdir(path.join(root, 'account-a', 'vendor.events'), { recursive: true });
    await mkdir(path.join(root, 'account-b', 'vendor.events'), { recursive: true });
    const source = new DatabaseSync(path.join(root, 'account-a', 'vendor.events', 'events.sqlite'));
    source.exec("CREATE TABLE events (id TEXT, scope_id TEXT); INSERT INTO events VALUES ('e1', 'scope-a'), ('e2', 'scope-a'), ('e3', 'scope-x');");
    source.close();
    await writeFile(path.join(root, 'account-b', 'vendor.events', 'events.sqlite'), 'target data');
    const plan = await planPluginDataAdoption(stopped as never, { rootDir: root, fromAccountId: 'account-a', toAccountId: 'account-b', watchScopeIds: ['scope-a'] });
    expect(plan.blockers).toEqual([]);
    expect(plan.source.scopeRows).toEqual({ 'scope-a': 2 });
    const receipt = await adoptPluginDatabases(stopped as never, { rootDir: root, fromAccountId: 'account-a', toAccountId: 'account-b', label: 't&m' });
    expect(receipt.copied).toBe(1);
    expect((await readdir(path.join(root, 'account-b', 'vendor.events')))).toEqual(['events.sqlite']);
    expect(await readFile(path.join(receipt.backupDir, 'vendor.events', 'events.sqlite'), 'utf8')).toBe('target data');
    expect((await readdir(path.join(root, 'account-a', 'vendor.events')))).toEqual(['events.sqlite']);
    await restorePluginDatabaseBackup({ receipt });
    expect(await readFile(path.join(root, 'account-b', 'vendor.events', 'events.sqlite'), 'utf8')).toBe('target data');
  });

  it('refuses while either runtime may have the files open', async () => {
    const running = dbWith({ running: ['bot-b'] });
    await expect(adoptPluginDatabases(running as never, { rootDir: '/nonexistent', fromAccountId: 'a', toAccountId: 'b', label: 'x' })).rejects.toThrow('Stop bot-b first');
  });

  it('refuses when the accounts stand at different data versions or a source file lacks an operator migration', async () => {
    const root = await mkdtemp(path.join(os.tmpdir(), 'adopt-'));
    const { DatabaseSync } = createRequire(__filename)('node:sqlite') as { DatabaseSync: new (file: string) => { exec(sql: string): void; close(): void } };
    for (const [account, applied] of [['account-a', ['001_init.sql']], ['account-b', ['001_init.sql', '002_cutover.sql', '003_more.sql']]] as const) {
      await mkdir(path.join(root, account, 'vendor.gallery'), { recursive: true });
      const file = new DatabaseSync(path.join(root, account, 'vendor.gallery', 'gallery.sqlite'));
      file.exec('CREATE TABLE _plugin_database_migrations (name TEXT PRIMARY KEY, appliedAt TEXT NOT NULL);');
      for (const name of applied) file.exec(`INSERT INTO _plugin_database_migrations VALUES ('${name}', 'now');`);
      file.close();
    }
    const db = dbWith({
      ledger: [{ account: 'account-a', pluginId: 'vendor.gallery', toDataVersion: '11' }, { account: 'account-b', pluginId: 'vendor.gallery', toDataVersion: '12' }],
      installed: [{ pluginId: 'vendor.gallery', packageManifestJson: { databases: [{ name: 'gallery', operatorMigrations: ['002_cutover.sql'] }] } }]
    });
    const plan = await planPluginDataAdoption(db as never, { rootDir: root, fromAccountId: 'account-a', toAccountId: 'account-b' });
    expect(plan.dataVersions).toEqual({ 'vendor.gallery': { source: '11', target: '12' } });
    expect(plan.blockers.join(' ')).toContain('version 11, the target\'s at 12');
    expect(plan.blockers.join(' ')).toContain('lacks operator migration(s) 002_cutover.sql');
    expect(plan.pendingOnAdoptedFiles).toEqual([{ plugin: 'vendor.gallery', database: 'gallery', migrations: ['002_cutover.sql', '003_more.sql'] }]);
    await expect(adoptPluginDatabases(db as never, { rootDir: root, fromAccountId: 'account-a', toAccountId: 'account-b', label: 'x' })).rejects.toThrow('align them first');
  });
});
