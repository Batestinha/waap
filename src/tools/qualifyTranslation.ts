import { parseArgs } from 'node:util';
import { readFile, writeFile } from 'node:fs/promises';
import { z } from 'zod';
import { loadRuntimeEnv } from '../platform/config/env';
import { loadConfig } from '../platform/config/runtimeConfig';
import { prisma } from '../platform/db/prisma';
import { PrismaAssistantAccountRouteStore } from '../platform/nlAssistant/accounts';
import { normalizeLocale } from '../platform/i18n/locale';
import { buildTranslationEntry, sourceTextHash } from '../platform/i18n/languagePackTranslation';
import { qualificationFingerprint, qualificationPrefix, RoutedTranslationProvider } from '../platform/i18n/routedTranslation';
import { corpusSha256, qualificationEvidence, translationCorpus } from '../platform/i18n/translationQualification';

const marks = z.enum(['accepted', 'style', 'meaning']);
const reportSchema = z.object({
  fingerprint: z.string(), sourceLocale: z.string(), targetLocale: z.string(), corpusSha256: z.literal(corpusSha256),
  rows: z.array(z.object({ id: z.number(), source: z.string(), reference: z.string(), output: z.string(), grade: marks.nullable() })).length(40)
});
type Report = z.infer<typeof reportSchema>;
function digest(report: Report): string {
  return sourceTextHash(JSON.stringify(reportSchema.parse({ ...report, rows: report.rows.map(row => ({ ...row, grade: null })) })));
}
async function main() {
  const { positionals, values } = parseArgs({ allowPositionals: true, options: {
    account: { type: 'string' }, from: { type: 'string' }, to: { type: 'string' }, report: { type: 'string' }, reviewer: { type: 'string' }
  } });
  const action = positionals[0];
  if (!values.account || !values.from || !values.to || !values.report || !['evaluate','approve'].includes(action ?? '') || positionals.length !== 1) {
    throw new Error('Use evaluate or approve with --account ID --from LOCALE --to LOCALE --report PATH. Approval requires --reviewer NAME.');
  }
  loadRuntimeEnv();
  const config = loadConfig();
  const sourceLocale = normalizeLocale(values.from), targetLocale = normalizeLocale(values.to);
  const corpus = translationCorpus(sourceLocale, targetLocale);
  const account = (await new PrismaAssistantAccountRouteStore(prisma, 'translation').listActive()).find(item => item.id === values.account);
  if (!account) throw new Error('Choose an active AI account.');
  const fingerprint = qualificationFingerprint(account);
  const key = qualificationPrefix(sourceLocale, targetLocale) + fingerprint;
  const trialKey = key.replace('translationQualification.', 'translationTrial.');
  if (action === 'approve') {
    const report = reportSchema.parse(JSON.parse(await readFile(values.report, 'utf8')));
    const reportSha256 = digest(report);
    const trial = await prisma.botSetting.findUnique({ where: { key: trialKey } });
    if (trial?.valueJson !== reportSha256 || report.fingerprint !== fingerprint ||
      report.sourceLocale !== sourceLocale || report.targetLocale !== targetLocale || report.rows.some(row => row.grade === null)) {
      throw new Error('Review every row of the latest evaluation for this account and language direction.');
    }
    const evidence = qualificationEvidence.parse({ corpusSha256, reportSha256, structural: report.rows.length,
      accepted: report.rows.filter(row => row.grade === 'accepted').length, criticalErrors: report.rows.filter(row => row.grade === 'meaning').length,
      reviewedBy: values.reviewer, reviewedAt: new Date().toISOString() });
    await prisma.botSetting.upsert({ where: { key }, create: { key, valueJson: evidence }, update: { valueJson: evidence } });
    console.log(`Qualified ${account.provider} ${account.model} for ${sourceLocale} → ${targetLocale} (${evidence.accepted}/40).`);
    return;
  }
  const provider = new RoutedTranslationProvider(prisma, config, { feature: 'core.translation-qualification' });
  const report: Report = { fingerprint, sourceLocale, targetLocale, corpusSha256, rows: [] };
  for (let offset = 0; offset < corpus.length; offset += 4) {
    const batch = corpus.slice(offset, offset + 4);
    const entries = batch.map(row => buildTranslationEntry({ namespace: 'benchmark', key: String(row.id), source: row.source }));
    const outputs = await provider.evaluate({ sourceLocale, targetLocale, entries }, account.id);
    for (const row of batch) {
      const result = outputs.find(item => item.key === String(row.id));
      if (!result) throw new Error('Incomplete benchmark.');
      report.rows.push({ ...row, output: result.translated, grade: null });
    }
  }
  const valueJson = digest(report);
  await writeFile(values.report, JSON.stringify(report, null, 2) + '\n', { flag: 'wx', mode: 0o600 });
  await prisma.botSetting.upsert({ where: { key: trialKey }, create: { key: trialKey, valueJson }, update: { valueJson } });
  console.log(`Review ${report.rows.length} translations in ${values.report}. Mark each grade accepted, style, or meaning.`);
}

main().catch(error => { console.error(error instanceof Error ? error.message : 'Qualification failed.'); process.exitCode = 1; })
  .finally(() => prisma.$disconnect());
