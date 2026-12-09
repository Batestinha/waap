import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { withScopeClockContext } from '../src/platform/governance/scopes/scopeClockContext';
import { componentEvidence, scopedReleaseContext } from '../src/platform/pluginRuntime/runtime/releaseContext';
import { journalEvidence, releaseJournal } from '../src/platform/pluginRuntime/runtime/releaseJournal';
import { communitySetupFacts } from '../src/platform/pluginRuntime/runtime/communitySetup';

const before = { since: '2026-11-01T00:00:00.000Z' };
const a = 'a'.repeat(40), b = 'b'.repeat(40), c = 'c'.repeat(40);
describe('edition release evidence', () => {
  it('resumes a bounded offline journal at the exact reviewed revision', () => {
    const journal = { component: 'example', version: '2', repository: 'owner/example', revision: c, entries: [
      { revision: c, at: '2026-12-01T12:00:00Z', notes: 'New member workflow' },
      { revision: b, at: '2026-11-22T12:00:00Z', notes: 'A'.repeat(2545) },
      { revision: a, at: '2026-10-22T12:00:00Z', notes: 'Old feature' }
    ] };
    const first = journalEvidence(journal, before);
    expect(first.checkpoint.revision).toBe(b);
    const next = journalEvidence(journal, first.checkpoint);
    expect(next.notes).toBe('New member workflow');
    expect(next.url).toBe('https://github.com/owner/example/releases/tag/v2');
    expect(journalEvidence(journal, next.checkpoint).notes).toBe('');
  });

  it('says a journal is partial when its history does not reach back to the checkpoint', () => {
    const entries = (oldest: string) => [{ revision: c, at: '2026-12-01T12:00:00Z', notes: 'New' }, { revision: b, at: oldest, notes: 'Older' }];
    const journal = (coversSince: string | null | undefined, oldest = '2026-11-20T00:00:00Z') =>
      ({ component: 'x', version: '1', repository: 'o/x', revision: c, entries: entries(oldest), ...(coversSince !== undefined && { coversSince }) });
    // A span that starts after the checkpoint's date: older changes can't be read.
    expect(journalEvidence(journal('2026-11-15T00:00:00Z'), before).partial).toBe(true);
    expect(journalEvidence(journal('2026-10-15T00:00:00Z'), before).partial).toBeUndefined();
    // The whole history is listed.
    expect(journalEvidence(journal(null), before).partial).toBeUndefined();
    // Older journals: a short one is whole; one of 36 entries or more may have dropped older entries.
    expect(journalEvidence(journal(undefined), before).partial).toBeUndefined();
    const full = { ...journal(undefined), entries: Array.from({ length: 36 }, (_, i) => ({ revision: i.toString(16).padStart(40, '0'),
      at: new Date(Date.parse('2026-12-01T00:00:00Z') - i * 3_600_000).toISOString(), notes: 'n' + i })) };
    full.revision = full.entries[0]!.revision;
    expect(journalEvidence(full, before).partial).toBe(true);
    // Resuming at a revision the journal lists needs nothing older.
    expect(journalEvidence(journal('2026-11-15T00:00:00Z'), { ...before, revision: b }).partial).toBeUndefined();
  });

  it('keeps the previous checkpoint when the exact deployed head cannot be read', async () => {
    const result = await componentEvidence({ name: 'WABP', version: 'short', repo: 'Batestinha/wabp', ref: c },
      { ...before, revision: a }, async () => { throw new Error('unavailable'); });
    expect(result).toMatchObject({ unavailable: true, notes: '', checkpoint: { ...before, revision: a } });
  });

  it('only reads releases of enabled plugins in the actual invocation scope', async () => {
    const snapshot = JSON.parse(readFileSync(join(process.cwd(), 'docs/edition-sources/official.address-book-sync.json'), 'utf8')) as { version: string };
    const manager = { listManifests: () => [{ pluginId: 'official.address-book-sync', name: 'Address Book Sync', version: snapshot.version },
      { pluginId: 'other', version: '1' }], isEnabled: vi.fn(async (id: string, scope: string) => id !== 'other' && scope === 'room') };
    const db = { pluginInstallation: { findMany: async () => [{ pluginId: 'official.address-book-sync',
      version: snapshot.version, installedPath: null, sourceUri: 'file:///local/archive.tgz' }] } };
    const context = scopedReleaseContext(manager as never, db as never, undefined);
    await expect(context.read({ ...before, checkpoints: {} })).rejects.toThrow('scope');
    const rows = await withScopeClockContext({ scopeId: 'room' }, () => context.read({ ...before, checkpoints: {} }));
    expect(rows.map(r => r.component)).toEqual(['WABP', 'official.address-book-sync']);
    // Core API 0.3.74: each source carries its display name.
    expect(rows.map(r => r.name)).toEqual(['WABP', 'Address Book Sync']);
    expect(rows[1]?.unavailable).toBeUndefined();
    expect(manager.isEnabled).toHaveBeenCalledWith('other', 'room');
  });

  it("names a source by its installed package's wa-plugin.json when its code manifest has none (12-09)", async () => {
    const snapshot = JSON.parse(readFileSync(join(process.cwd(), 'docs/edition-sources/official.address-book-sync.json'), 'utf8')) as { version: string };
    const dir = mkdtempSync(join(tmpdir(), 'edition-package-'));
    writeFileSync(join(dir, 'wa-plugin.json'), JSON.stringify({ name: 'Address Book Sync', id: 'official.address-book-sync' }));
    const broken = mkdtempSync(join(tmpdir(), 'edition-package-'));
    writeFileSync(join(broken, 'wa-plugin.json'), '{');
    const rows = async (installedPath: string | null, name?: string) => {
      const manager = { listManifests: () => [{ pluginId: 'official.address-book-sync', ...(name && { name }), version: snapshot.version }], isEnabled: async () => true };
      const db = { pluginInstallation: { findMany: async () => [{ pluginId: 'official.address-book-sync', version: snapshot.version, installedPath, sourceUri: 'file:///a.tgz' }] } };
      return withScopeClockContext({ scopeId: 'room' }, () => scopedReleaseContext(manager as never, db as never, undefined).read({ ...before, checkpoints: {} }));
    };
    expect((await rows(dir)).map(r => r.name)).toEqual(['WABP', 'Address Book Sync']);
    // The package's name first, as the console shows it; an unreadable package falls back to the manifest's, or none.
    expect((await rows(dir, 'Old name'))[1]?.name).toBe('Address Book Sync');
    expect((await rows(broken, 'Manifest name'))[1]?.name).toBe('Manifest name');
    expect((await rows(null))[1]?.name).toBeUndefined();
  });

  it('prefers the release operator snapshot for the exact version, then the archive journal', async () => {
    const snapshot = JSON.parse(readFileSync(join(process.cwd(), 'docs/edition-sources/official.event-manager.json'), 'utf8')) as { version: string; revision: string };
    const dir = mkdtempSync(join(tmpdir(), 'edition-archive-'));
    const own = { component: 'official.event-manager', version: snapshot.version, repository: 'o/em', revision: c,
      entries: [{ revision: c, at: '2026-12-01T00:00:00Z', notes: 'archive' }] };
    writeFileSync(join(dir, 'edition-releases.json'), JSON.stringify(own));
    expect((await releaseJournal('official.event-manager', snapshot.version, dir))?.revision).toBe(snapshot.revision);
    writeFileSync(join(dir, 'edition-releases.json'), JSON.stringify({ ...own, version: '99.0.0' }));
    expect((await releaseJournal('official.event-manager', '99.0.0', dir))?.revision).toBe(c);
  });

  it('says how the scope is set up: which archive website serves it and who the AI assistant answers (Core API 0.3.74)', async () => {
    const sources = (archiveSite: 'wabp' | 'separate' | undefined, serves: boolean, audience: 'off' | 'staff' | 'members') =>
      ({ archiveSite, archiveWebsiteServes: vi.fn(async () => serves), assistantAudience: async () => audience });
    // A separate archive site (12-09): WABP's own site's sign-in links are not news there.
    const separate = await communitySetupFacts('room', sources('separate', true, 'staff'));
    expect(separate[0]).toMatch(/separate archive site.*not WABP's own.*one-time \/chatarchive sign-in links.*do not reach/);
    expect(separate[1]).toMatch(/only people given access.*do not reach the members/);
    expect((await communitySetupFacts('room', sources('wabp', true, 'members')))).toEqual([
      expect.stringMatching(/WABP's own archive site serves this community/), expect.stringMatching(/every member/)]);
    // The installation's site does not serve this scope, or there is no site: none.
    for (const site of ['wabp', 'separate', undefined] as const) {
      expect((await communitySetupFacts('room', sources(site, false, 'off')))[0]).toMatch(/^Archive website: none/);
    }
    // A fact that can't be read is left out.
    const broken = { archiveSite: 'wabp' as const, archiveWebsiteServes: async () => { throw new Error('down'); }, assistantAudience: async () => { throw new Error('down'); } };
    expect(await communitySetupFacts('room', broken)).toEqual([]);
    // Through the release context: only in a scope, and without sources no facts.
    const manager = { listManifests: () => [], isEnabled: async () => true };
    const db = { pluginInstallation: { findMany: async () => [] } };
    await expect(scopedReleaseContext(manager as never, db as never, undefined).setup!()).rejects.toThrow('scope');
    expect(await withScopeClockContext({ scopeId: 'room' }, () => scopedReleaseContext(manager as never, db as never, undefined).setup!())).toEqual({ facts: [] });
    const withSetup = scopedReleaseContext(manager as never, db as never, undefined, sources('separate', true, 'members'));
    expect((await withScopeClockContext({ scopeId: 'room' }, () => withSetup.setup!())).facts).toHaveLength(2);
  });

  // The generator (scripts/edition-release-journal.py) is tested in editionReleaseJournalScript.test.ts: this file runs in
  // the image (the console's 'edition release evidence' suite), which has neither git nor python3.
  it('every snapshot names its version, reaches back and keeps descriptions without trailers', () => {
    for (const name of ['official.event-manager', 'official.onboarding', 'official.bot-news']) {
      const journal = JSON.parse(readFileSync(join(process.cwd(), 'docs/edition-sources', name + '.json'), 'utf8')) as
        { version: string; revision: string; coversSince?: string | null; entries: Array<{ revision: string; notes: string }> };
      expect(journal.version).toMatch(/^\d+\.\d+\.\d+$/);
      expect(journal.entries[0]?.revision).toBe(journal.revision);
      expect(journal.coversSince === null || typeof journal.coversSince === 'string').toBe(true);
      expect(journal.entries.some(e => e.notes.includes('\n'))).toBe(true);
      expect(journal.entries.every(e => e.notes.length <= 4500 && !/co-authored-by:/i.test(e.notes))).toBe(true);
    }
  });
});
