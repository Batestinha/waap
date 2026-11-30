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
    const mine = job('event%3Aremind%3A1', { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-a', groupId: 'group-a1',
      commandConversation: { id: 'c1', runtimeBindingId: 'bot-a' } });
    const other = job('other', { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-b' });
    const host = { ...job('host', { scopeId: 'scope-a' }), name: 'contacts.refresh' };
    const source = queue({ delayed: [mine, other, host] });
    const target = queue();
    await expect(planScopeJobs(source as never, ['scope-a'])).resolves.toEqual({ movable: 1, active: 0, byPlugin: { 'vendor.events': 1 } });
    await expect(moveScopeJobs({ source: source as never, target: target as never, scopeIds: ['scope-a'], groupMap: new Map([['group-a1', 'group-b1']]), now: new Date(31_000) }))
      .resolves.toEqual({ moved: 1, skipped: 0 });
    expect(target.added).toEqual([{ name: 'plugin.job', data: { type: 'plugin.job', payload: { pluginId: 'vendor.events', jobName: 'remind', scopeId: 'scope-a', groupId: 'group-b1' } },
      opts: { attempts: 3, jobId: 'event%3Aremind%3A1', delay: 30_000 } }]);
    expect(mine.remove).toHaveBeenCalledOnce();
    expect(other.remove).not.toHaveBeenCalled();
    expect(host.remove).not.toHaveBeenCalled();
  });

  it('refuses while a job of the scope is running on the source', async () => {
    const source = queue({ active: [job('busy', { scopeId: 'scope-a' })] });
    await expect(moveScopeJobs({ source: source as never, target: queue() as never, scopeIds: ['scope-a'], groupMap: new Map() })).rejects.toThrow('running on the source');
  });
});

describe('plugin data adoption', () => {
  const stopped = { runtimeBinding: { findMany: vi.fn(async () => [{ id: 'bot-a', desiredRunning: false }, { id: 'bot-b', desiredRunning: false }]) } };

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
    const running = { runtimeBinding: { findMany: vi.fn(async () => [{ id: 'bot-b', desiredRunning: true }]) } };
    await expect(adoptPluginDatabases(running as never, { rootDir: '/nonexistent', fromAccountId: 'a', toAccountId: 'b', label: 'x' })).rejects.toThrow('Stop bot-b first');
  });
});
