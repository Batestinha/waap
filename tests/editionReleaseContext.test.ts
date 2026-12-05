import { describe, expect, it, vi } from 'vitest';
import { withScopeClockContext } from '../src/platform/governance/scopes/scopeClockContext';
import { componentEvidence, scopedReleaseContext } from '../src/platform/pluginRuntime/runtime/releaseContext';
import { journalEvidence } from '../src/platform/pluginRuntime/runtime/releaseJournal';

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

  it('keeps the previous checkpoint when the exact deployed head cannot be read', async () => {
    const result = await componentEvidence({ name: 'WABP', version: 'short', repo: 'Batestinha/wabp', ref: c },
      { ...before, revision: a }, async () => { throw new Error('unavailable'); });
    expect(result).toMatchObject({ unavailable: true, notes: '', checkpoint: { ...before, revision: a } });
  });

  it('only reads releases of enabled plugins in the actual invocation scope', async () => {
    const manager = { listManifests: () => [{ pluginId: 'official.address-book-sync', version: '0.3.11' },
      { pluginId: 'other', version: '1' }], isEnabled: vi.fn(async (id: string, scope: string) => id !== 'other' && scope === 'room') };
    const db = { pluginInstallation: { findMany: async () => [{ pluginId: 'official.address-book-sync',
      version: '0.3.11', installedPath: null, sourceUri: 'file:///local/archive.tgz' }] } };
    const context = scopedReleaseContext(manager as never, db as never, undefined);
    await expect(context.read({ ...before, checkpoints: {} })).rejects.toThrow('scope');
    const rows = await withScopeClockContext({ scopeId: 'room' }, () => context.read({ ...before, checkpoints: {} }));
    expect(rows.map(r => r.component)).toEqual(['WABP', 'official.address-book-sync']);
    expect(rows[1]?.unavailable).toBeUndefined();
    expect(manager.isEnabled).toHaveBeenCalledWith('other', 'room');
  });
});
