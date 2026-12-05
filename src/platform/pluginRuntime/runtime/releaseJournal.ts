import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { PluginReleaseCheckpoint, PluginReleaseEvidence } from '../../../../packages/plugin-sdk/src/ai';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const journalSchema = z.object({
  component: z.string(), version: z.string(), revision: sha, repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  entries: z.array(z.object({ revision: sha, at: z.string().datetime({ offset: true }), notes: z.string().max(4500) })).min(1).max(128)
});
export type ReleaseJournal = z.infer<typeof journalSchema>;

export async function releaseJournal(component: string, version: string, installedPath?: string | null) {
  if (!/^[\w.-]+$/.test(component)) return;
  const paths = [join(process.cwd(), 'docs', 'edition-sources', component + '.json')];
  if (installedPath) paths.unshift(join(installedPath, 'edition-releases.json'));
  for (const path of paths) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > 200_000) continue;
      const parsed = journalSchema.safeParse(JSON.parse(await file.readFile('utf8')));
      if (parsed.success && parsed.data.component === component && parsed.data.entries[0]?.revision === parsed.data.revision &&
        (component === 'WABP' ? parsed.data.revision === version : parsed.data.version === version)) return parsed.data;
    } catch { /* Older archives may lack a readable journal. */ }
    finally { await file.close(); }
  }
}

export function journalEvidence(journal: ReleaseJournal, before: PluginReleaseCheckpoint): PluginReleaseEvidence {
  const { component, version, revision, repository, entries } = journal;
  const base = 'https://github.com/' + repository;
  const at = before.revision ? entries.findIndex(entry => entry.revision === before.revision) : -1;
  const pending = (at >= 0 ? entries.slice(0, at) : entries.filter(e => Date.parse(e.at) > Date.parse(before.since))).reverse();
  const notes: string[] = [];
  let through = revision;
  for (const entry of pending) {
    if (notes.length && notes.join('\n').length + entry.notes.length > 2550) break;
    notes.push(entry.notes);
    through = entry.revision;
  }
  const url = through === revision && version ? base + '/releases/tag/v' + encodeURIComponent(version) : base + '/commit/' + through;
  return { component, version: version || revision.slice(0, 12), url, notes: notes.join('\n'), checkpoint: { since: before.since, revision: through } };
}

