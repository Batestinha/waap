import { type PrismaClient } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { seedLanguagePackBaselines, type LanguagePackBaselineCapture } from '../src/platform/i18n/languagePackBaseline';
import { languageCatalogsSha256 } from '../src/platform/i18n/languagePackRefresh';

const commit = '1'.repeat(40);
const catalogs = { core: { greeting: 'Customized' } };
const capture: LanguagePackBaselineCapture = { schemaVersion: 1, sourceCommit: commit, capturedAt: '2026-09-12T12:00:00Z', packs: [{
  id: 'pack-1', whatsAppAccountId: 'account-1', source: '/app/language-packs/pt-PT', packId: 'community.pt-pt', locale: 'pt-PT', version: '1.0.0',
  persistedCatalogSha256: languageCatalogsSha256(catalogs), sourceCatalogs: { core: { greeting: 'Original' } }
}] };
function fixture(changes: Record<string, unknown> = {}) {
  const row = { ...capture.packs[0]!, enabled: false, catalogsJson: catalogs, sourceCatalogsJson: null as unknown, updatedAt: new Date(), ...changes };
  const update = vi.fn(async ({ data }) => Object.assign(row, data));
  const tx = { languagePackInstallation: { findUnique: vi.fn(async () => structuredClone(row)), update } };
  const transaction = vi.fn(async (fn) => fn(tx));
  return { row, update, transaction, db: { $transaction: transaction } as unknown as PrismaClient };
}
describe('previous-release language baseline adoption', () => {
  it('seeds only source metadata, preserving customized catalogs and disabled state, and can be retried', async () => {
    const f = fixture();
    expect(await seedLanguagePackBaselines(f.db, capture, commit)).toEqual({ seeded: 1, alreadySeeded: 0 });
    expect(f.row.catalogsJson).toEqual(catalogs);
    expect(f.row.enabled).toBe(false);
    expect(Object.keys(f.update.mock.calls[0]![0].data).sort()).toEqual(['refreshConflictsJson', 'sourceCatalogsJson', 'sourceProvenanceJson']);
    expect(f.update.mock.calls[0]![0].where).toMatchObject({ id: 'pack-1', whatsAppAccountId: 'account-1', updatedAt: f.row.updatedAt });
    expect(await seedLanguagePackBaselines(f.db, capture, commit)).toEqual({ seeded: 0, alreadySeeded: 1 });
    expect(f.update).toHaveBeenCalledTimes(1);
  });
  it.each([
    [{ whatsAppAccountId: 'different-account' }, 'installation drift'],
    [{ catalogsJson: { core: { greeting: 'Later edit' } } }, 'catalog drift'],
    [{ sourceCatalogsJson: { core: { greeting: 'Different baseline' } } }, 'already differs']
  ])('holds a stale capture without writing any metadata: %j', async (changes, reason) => {
    const f = fixture(changes);
    await expect(seedLanguagePackBaselines(f.db, capture, commit)).rejects.toThrow(reason);
    expect(f.update).not.toHaveBeenCalled();
  });
  it('rejects the wrong predecessor commit and duplicate installations before opening a transaction', async () => {
    const f = fixture();
    await expect(seedLanguagePackBaselines(f.db, capture, '2'.repeat(40))).rejects.toThrow('commit mismatch');
    await expect(seedLanguagePackBaselines(f.db, { ...capture, packs: [...capture.packs, ...capture.packs] }, commit)).rejects.toThrow('Duplicate');
    expect(f.transaction).not.toHaveBeenCalled();
  });
});
