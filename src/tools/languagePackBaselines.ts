import { readFile, writeFile } from 'node:fs/promises';
import { parseArgs } from 'node:util';
import { prisma } from '../platform/db/prisma';
import { captureLanguagePackBaselines, seedLanguagePackBaselines } from '../platform/i18n/languagePackBaseline';

async function main(): Promise<void> {
  const { values } = parseArgs({ options: {
    capture: { type: 'boolean' }, seed: { type: 'boolean' }, file: { type: 'string' }, 'source-commit': { type: 'string' }
  } });
  const sourceCommit = values['source-commit'];
  if (Boolean(values.capture) === Boolean(values.seed) || !values.file || !sourceCommit || !/^[a-f0-9]{40}$/.test(sourceCommit)) {
    throw new Error('Use --capture or --seed with --file and the exact previous --source-commit.');
  }
  if (values.capture) {
    const capture = await captureLanguagePackBaselines(prisma, sourceCommit);
    await writeFile(values.file, JSON.stringify(capture, null, 2) + '\n', { encoding: 'utf8', flag: 'wx', mode: 0o600 });
    console.log(JSON.stringify({ captured: capture.packs.length, file: values.file, sourceCommit }));
  } else {
    const result = await seedLanguagePackBaselines(prisma, JSON.parse(await readFile(values.file, 'utf8')), sourceCommit);
    console.log(JSON.stringify(result));
  }
}

main().catch(error => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
}).finally(() => prisma.$disconnect());
