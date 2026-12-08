import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { join } from 'node:path';
import { z } from 'zod';
import type { PluginReleaseCheckpoint, PluginReleaseEvidence } from '../../../../packages/plugin-sdk/src/ai';

const sha = z.string().regex(/^[a-f0-9]{40}$/);
const journalSchema = z.object({
  component: z.string(), version: z.string(), revision: sha, repository: z.string().regex(/^[\w.-]+\/[\w.-]+$/),
  // 12-08: how far back the entries reach. Every first-parent commit after `coversSince` is listed; null lists the whole
  // history. Journals written before carry neither and kept the last 36 (plugins) or 96 (WABP) commits.
  coversSince: z.string().datetime({ offset: true }).nullable().optional(),
  entries: z.array(z.object({ revision: sha, at: z.string().datetime({ offset: true }), notes: z.string().max(4500) })).min(1).max(5000)
});
export type ReleaseJournal = z.infer<typeof journalSchema>;

/**
 * Release evidence with `partial`: the journal's history does not reach back to the checkpoint, so changes made between
 * the last edition and the oldest entry can't be read. Asking again doesn't help; the source is only partly covered.
 * Not in the SDK's type yet (no SDK release for one optional output field); plugins read it as optional.
 */
export type JournalEvidence = PluginReleaseEvidence & { partial?: true };

/** A journal of this size or larger, from before `coversSince`, may have dropped its oldest entries. */
const LEGACY_JOURNAL_LIMIT = 36;
const MAX_JOURNAL_BYTES = 4_000_000;

/**
 * The release operator's snapshot for the exact version comes first (12-08: it is written with the current generator,
 * which keeps commit descriptions), then the journal an archive carries beside its manifest.
 */
export async function releaseJournal(component: string, version: string, installedPath?: string | null) {
  if (!/^[\w.-]+$/.test(component)) return;
  const paths = [join(process.cwd(), 'docs', 'edition-sources', component + '.json')];
  if (installedPath) paths.push(join(installedPath, 'edition-releases.json'));
  for (const path of paths) {
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK).catch(() => undefined);
    if (!file) continue;
    try {
      const stat = await file.stat();
      if (!stat.isFile() || stat.size > MAX_JOURNAL_BYTES) continue;
      const parsed = journalSchema.safeParse(JSON.parse(await file.readFile('utf8')));
      if (parsed.success && parsed.data.component === component && parsed.data.entries[0]?.revision === parsed.data.revision &&
        (component === 'WABP' ? parsed.data.revision === version : parsed.data.version === version)) return parsed.data;
    } catch { /* Older archives may lack a readable journal. */ }
    finally { await file.close(); }
  }
}

/** Whether the journal holds every first-parent commit since `since`. */
function reachesBack(journal: ReleaseJournal, since: string): boolean {
  if (journal.coversSince === null) return true;
  if (journal.coversSince !== undefined) return Date.parse(journal.coversSince) <= Date.parse(since);
  const oldest = journal.entries.at(-1)!;
  return journal.entries.length < LEGACY_JOURNAL_LIMIT || Date.parse(oldest.at) <= Date.parse(since);
}

/** The default window per reading: callers read again from the returned checkpoint until the notes come back empty. */
const NOTES_PER_READING = 2550;

export function journalEvidence(journal: ReleaseJournal, before: PluginReleaseCheckpoint): JournalEvidence {
  const { component, version, revision, repository, entries } = journal;
  const base = 'https://github.com/' + repository;
  const at = before.revision ? entries.findIndex(entry => entry.revision === before.revision) : -1;
  const pending = (at >= 0 ? entries.slice(0, at) : entries.filter(e => Date.parse(e.at) > Date.parse(before.since))).reverse();
  const notes: string[] = [];
  let through = revision;
  for (const entry of pending) {
    if (notes.length && notes.join('\n').length + entry.notes.length > NOTES_PER_READING) break;
    notes.push(entry.notes);
    through = entry.revision;
  }
  const url = through === revision && version ? base + '/releases/tag/v' + encodeURIComponent(version) : base + '/commit/' + through;
  // Resuming at a reviewed revision the journal still lists needs nothing older.
  const partial = at < 0 && !reachesBack(journal, before.since);
  return { component, version: version || revision.slice(0, 12), url, notes: notes.join('\n'), checkpoint: { since: before.since, revision: through },
    ...(partial && { partial: true as const }) };
}
