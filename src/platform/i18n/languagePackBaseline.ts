import { Prisma, type PrismaClient } from '@prisma/client';
import { z } from 'zod';
import { readLanguagePackDirectory } from './languagePackLoader';
import { languageCatalogsSha256 } from './languagePackRefresh';
import { languagePackCatalogsSchema } from './schemas';

export const languagePackBaselineCaptureSchema = z.object({
  schemaVersion: z.literal(1),
  sourceCommit: z.string().regex(/^[a-f0-9]{40}$/),
  capturedAt: z.string().datetime(),
  packs: z.array(z.object({
    id: z.string().min(1), whatsAppAccountId: z.string().min(1), source: z.string().min(1),
    packId: z.string().min(1), version: z.string().min(1), locale: z.string().min(1),
    persistedCatalogSha256: z.string().regex(/^[a-f0-9]{64}$/), sourceCatalogs: languagePackCatalogsSchema
  }).strict())
}).strict().superRefine((value, ctx) => {
  if (new Set(value.packs.map(pack => pack.id)).size !== value.packs.length) {
    ctx.addIssue({ code: z.ZodIssueCode.custom, message: 'Duplicate language pack installation' });
  }
});
export type LanguagePackBaselineCapture = z.infer<typeof languagePackBaselineCaptureSchema>;

/** Run against the previous release's source before enabling any new catalog writers. */
export async function captureLanguagePackBaselines(db: PrismaClient, sourceCommit: string): Promise<LanguagePackBaselineCapture> {
  const packs = await db.languagePackInstallation.findMany({
    where: { source: { not: null } }, orderBy: { id: 'asc' },
    // This deliberately uses only columns present before the additive baseline migration.
    select: { id: true, whatsAppAccountId: true, source: true, packId: true, version: true, locale: true, catalogsJson: true }
  });
  const captured: LanguagePackBaselineCapture['packs'] = [];
  for (const pack of packs) {
    if (!pack.source) throw new Error(`Missing source for language pack ${pack.id}`);
    const definition = await readLanguagePackDirectory(pack.source);
    if (definition.manifest.packId !== pack.packId || definition.manifest.version !== pack.version || definition.manifest.locale !== pack.locale) {
      throw new Error(`Language pack source identity mismatch for ${pack.id}`);
    }
    captured.push({ id: pack.id, whatsAppAccountId: pack.whatsAppAccountId, source: pack.source,
      packId: pack.packId, version: pack.version, locale: pack.locale,
      persistedCatalogSha256: languageCatalogsSha256(languagePackCatalogsSchema.parse(pack.catalogsJson)), sourceCatalogs: definition.catalogs });
  }
  return languagePackBaselineCaptureSchema.parse({ schemaVersion: 1, sourceCommit, capturedAt: new Date().toISOString(), packs: captured });
}

/** Backfill source metadata atomically; never change catalogs, settings, IDs or enabled state. */
export async function seedLanguagePackBaselines(db: PrismaClient, input: unknown, expectedSourceCommit: string): Promise<{ seeded: number; alreadySeeded: number }> {
  const capture = languagePackBaselineCaptureSchema.parse(input);
  if (capture.sourceCommit !== expectedSourceCommit) throw new Error('Language baseline source commit mismatch');
  return db.$transaction(async tx => {
    let seeded = 0;
    let alreadySeeded = 0;
    for (const captured of capture.packs) {
      const pack = await tx.languagePackInstallation.findUnique({ where: { id: captured.id } });
      if (!pack || pack.whatsAppAccountId !== captured.whatsAppAccountId || pack.source !== captured.source ||
          pack.packId !== captured.packId || pack.version !== captured.version || pack.locale !== captured.locale) {
        throw new Error(`Language baseline installation drift for ${captured.id}`);
      }
      if (languageCatalogsSha256(languagePackCatalogsSchema.parse(pack.catalogsJson)) !== captured.persistedCatalogSha256) {
        throw new Error(`Language baseline catalog drift for ${captured.id}`);
      }
      if (pack.sourceCatalogsJson != null) {
        if (languageCatalogsSha256(languagePackCatalogsSchema.parse(pack.sourceCatalogsJson)) !== languageCatalogsSha256(captured.sourceCatalogs)) {
          throw new Error(`Language baseline already differs for ${captured.id}`);
        }
        alreadySeeded += 1;
        continue;
      }
      const provenance = Object.fromEntries(Object.entries(captured.sourceCatalogs).map(([namespace, catalog]) => [namespace, {
        kind: 'directory', source: captured.source, version: captured.version, catalogSha256: languageCatalogsSha256({ [namespace]: catalog })
      }]));
      await tx.languagePackInstallation.update({
        where: { id: pack.id, whatsAppAccountId: pack.whatsAppAccountId, updatedAt: pack.updatedAt, sourceCatalogsJson: { equals: Prisma.DbNull } },
        data: { sourceCatalogsJson: captured.sourceCatalogs, sourceProvenanceJson: provenance, refreshConflictsJson: [] }
      });
      seeded += 1;
    }
    return { seeded, alreadySeeded };
  }, { isolationLevel: Prisma.TransactionIsolationLevel.Serializable });
}
