import { lstat, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import { journalEvidence, releaseJournal } from './releaseJournal';
import type { PrismaClient } from '@prisma/client';
import type { PluginReleaseCheckpoint, PluginReleaseContext, PluginReleaseEvidence } from '../../../../packages/plugin-sdk/src/ai';
import { communitySetupFacts, type CommunitySetupSources } from './communitySetup';
import { currentInvocationScopeId } from '../../governance/scopes/scopeClockContext';
import type { PluginManager } from '../manager/pluginManager';
import { MAX_PLUGIN_PACKAGE_MANIFEST_BYTES, PLUGIN_PACKAGE_MANIFEST_FILE } from '../manager/pluginPackageManifest';

/**
 * The name an installed package declares in its wa-plugin.json, as the console shows it (12-09: six plugins whose code
 * manifest has no name showed their IDs in Bot News' sources). Read once per installed path; undefined when unreadable.
 */
const declaredNames = new Map<string, Promise<string | undefined>>();
function declaredName(installedPath: string) {
  let name = declaredNames.get(installedPath);
  if (!name) {
    name = (async () => {
      const file = join(installedPath, PLUGIN_PACKAGE_MANIFEST_FILE);
      const stat = await lstat(file);
      if (!stat.isFile() || stat.size > MAX_PLUGIN_PACKAGE_MANIFEST_BYTES) return undefined;
      const parsed = z.object({ name: z.string().trim().min(1).max(100) }).safeParse(JSON.parse(await readFile(file, 'utf8')));
      return parsed.success ? parsed.data.name : undefined;
    })().catch(() => undefined);
    if (declaredNames.size >= 200) declaredNames.delete(declaredNames.keys().next().value!);
    declaredNames.set(installedPath, name);
  }
  return name;
}

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const commit = z.object({ sha, commit: z.object({ message: z.string() }) });
const compare = z.object({ status: z.string(), total_commits: z.number(), commits: commit.array(),
  files: z.array(z.object({ filename: z.string(), patch: z.string().optional() })).optional() });
const release = z.object({ body: z.string().nullable(), published_at: z.string() });
const checkpoint = z.object({ since: z.string().datetime(), revision: sha.optional() });
const inputSchema = z.object({ since: z.string().datetime(), checkpoints: z.record(checkpoint) });
const cache = new Map<string, { until: number; value: unknown }>();
/** `title` (Core API 0.3.74): the display name the evidence carries as `name`. */
type Component = { installedPath?: string | null; name: string; title?: string; version: string; repo?: string; ref?: string; tag?: string };
type Get = (url: string, signal?: AbortSignal) => Promise<unknown>;

async function github(url: string, signal?: AbortSignal): Promise<unknown> {
  const prior = cache.get(url);
  if (prior && prior.until > Date.now()) return prior.value;
  const timeout = AbortSignal.timeout(6000);
  const response = await fetch('https://api.github.com/repos/' + url, {
    headers: { Accept: 'application/vnd.github+json', 'User-Agent': 'WABP-release-context' },
    redirect: 'error', signal: signal ? AbortSignal.any([signal, timeout]) : timeout
  });
  if (!response.ok || !response.body) {
    await response.body?.cancel();
    throw new Error('Release source unavailable');
  }
  const reader = response.body.getReader();
  const chunks: Buffer[] = [];
  let size = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      size += chunk.value.length;
      if (size > 2_000_000) throw new Error('Release context exceeds size limit');
      chunks.push(Buffer.from(chunk.value));
    }
  } finally { await reader.cancel(); }
  const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8'));
  if (size < 100_000) {
    if (cache.size >= 160) cache.delete(cache.keys().next().value!);
    cache.set(url, { until: Date.now() + 15 * 60_000, value });
  }
  return value;
}

export async function componentEvidence(component: Component, before: PluginReleaseCheckpoint, get: Get, signal?: AbortSignal): Promise<PluginReleaseEvidence> {
  const { name, version, repo, ref, tag } = component;
  const baseUrl = repo ? 'https://github.com/' + repo : '';
  const fallback: PluginReleaseEvidence = { component: name, version, url: baseUrl, notes: '', checkpoint: before, unavailable: true };
  if (!repo || !ref) return fallback;
  const fetchPath = (path: string) => get(repo + '/' + path, signal);
  try {
    // Resolve tags to commits. Only the deployed core commit or installed archive's tag can be the head.
    const head = sha.safeParse(ref).success ? ref : commit.parse(await fetchPath('commits/' + encodeURIComponent(ref))).sha;
    const base = before.revision ?? commit.array().parse(await fetchPath('commits?sha=' + head + '&until=' + encodeURIComponent(before.since) + '&per_page=1'))[0]?.sha;
    const finish = (revision: string, notes: string, url: string): PluginReleaseEvidence =>
      ({ component: name, version, url, notes, checkpoint: { since: before.since, revision } });
    if (head === base) return finish(head, '', baseUrl + '/commit/' + head);
    const notes: string[] = [];
    let commits: z.infer<typeof commit>[];
    let through = head;
    if (base) {
      const diff = compare.parse(await fetchPath('compare/' + base + '...' + head + '?per_page=20&page=1'));
      if (diff.status !== 'ahead') return fallback;
      commits = diff.commits;
      if (diff.total_commits > commits.length && commits.length) through = commits.at(-1)!.sha;
      if (through === head) {
        const docs = diff.files?.filter(f => /(?:^|\/)(?:README|CHANGELOG|help).*\.md$/i.test(f.filename)).slice(0, 3) ?? [];
        for (const doc of docs) if (doc.patch) notes.push(doc.filename + '\n' + doc.patch.split('\n').filter(l => l.startsWith('+') || l.startsWith('-')).join('\n').slice(0, 900));
      }
    } else {
      commits = commit.array().parse(await fetchPath('commits?sha=' + head + '&per_page=20'));
    }
    const url = through === head && tag ? baseUrl + '/releases/tag/' + encodeURIComponent(tag) :
      base ? baseUrl + '/compare/' + base + '...' + through : baseUrl + '/commit/' + through;
    if (tag && through === head) {
      const data = release.parse(await fetchPath('releases/tags/' + encodeURIComponent(tag)));
      notes.unshift((data.body ?? '').split(/\n(?:Built by |## Assets)/i)[0]!.slice(0, 2500));
    }
    // Merge commits usually name the PR even when their subject is only a branch name.
    const pulls = new Set<number>();
    for (const { commit: { message } } of commits) {
      notes.push(message.slice(0, 320));
      const match = /(?:Merge pull request #|\(#)(\d+)/.exec(message);
      if (match) pulls.add(Number(match[1]));
    }
    for (const id of [...pulls].slice(-2)) {
      const pr = z.object({ title: z.string(), body: z.string().nullable() }).safeParse(await fetchPath('pulls/' + id).catch(() => null));
      if (pr.success) notes.unshift(pr.data.title + '\n' + (pr.data.body ?? '').slice(0, 750));
    }
    return finish(through, notes.filter(Boolean).join('\n\n').slice(0, 4400), url);
  } catch (error) {
    signal?.throwIfAborted();
    return fallback;
  }
}

/** `setup` (Core API 0.3.74): where the scope's setup facts come from; without it the setup has no facts. */
export function scopedReleaseContext(manager: Pick<PluginManager, 'listManifests' | 'isEnabled'>,
  db: Pick<PrismaClient, 'pluginInstallation'>, coreRevision: string | undefined, setup?: CommunitySetupSources): PluginReleaseContext {
  const scope = () => {
    const scopeId = currentInvocationScopeId();
    if (!scopeId) throw new Error('Release evidence requires a scope.');
    return scopeId;
  };
  return { async setup(input) {
    const scopeId = scope();
    input?.signal?.throwIfAborted();
    return { facts: setup ? await communitySetupFacts(scopeId, setup) : [] };
  }, async read(input) {
    const scopeId = scope();
    const { since, checkpoints } = inputSchema.parse(input);
    const manifests = manager.listManifests();
    const installed = await db.pluginInstallation.findMany({ where: { status: 'INSTALLED', pluginId: { in: manifests.map(m => m.pluginId) } },
      select: { pluginId: true, version: true, sourceUri: true, installedPath: true, sourceKind: true } });
    const components: Component[] = [{ name: 'WABP', title: 'WAAP', version: coreRevision?.slice(0, 12) ?? 'unknown',
      repo: 'Batestinha/waap', ...(coreRevision && sha.safeParse(coreRevision).success && { ref: coreRevision }) }];
    for (const m of manifests) {
      if (!await manager.isEnabled(m.pluginId, scopeId)) continue;
      const row = installed.find(r => r.pluginId === m.pluginId && r.version === m.version);
      if (row?.sourceKind === 'BUNDLED') continue;
      const source = /^https:\/\/github\.com\/([\w.-]+\/[\w.-]+)\/releases\/download\/([\w.-]+)\//i.exec(row?.sourceUri ?? '');
      // The installed package's own name first, as the console names plugins; then the loaded manifest's.
      const title = (row?.installedPath ? await declaredName(row.installedPath) : undefined) ?? m.name;
      components.push({ name: m.pluginId, ...(title && { title }), version: m.version, ...(row && { installedPath: row.installedPath }), ...(source && { repo: source[1]!, ref: source[2]!, tag: source[2]! }) });
    }
    const evidence: PluginReleaseEvidence[] = [];
    for (let i = 0; i < components.length; i += 3) {
      input.signal?.throwIfAborted();
      evidence.push(...await Promise.all(components.slice(i, i + 3).map(async c => {
        const old = checkpoints[c.name];
        const before = { since: old?.since ?? since, ...(old?.revision && { revision: old.revision }) };
        const journal = await releaseJournal(c.name, c.name === 'WABP' ? c.ref ?? '' : c.version, c.installedPath);
        const evidence = journal ? journalEvidence(journal, before) : await componentEvidence(c, before, github, input.signal);
        return c.title ? { ...evidence, name: c.title } : evidence;
      })));
    }
    return evidence;
  } };
}
