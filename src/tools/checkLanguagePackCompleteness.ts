import path from 'node:path';
import {
  checkLanguagePackCompleteness,
  collectDefaultLanguageCatalogs,
  formatLanguagePackCompletenessIssues
} from '../platform/i18n';

async function main(): Promise<void> {
  const result = await checkLanguagePackCompleteness({
    languagePacksDir: path.resolve(process.cwd(), 'language-packs'),
    sourceCatalogs: collectDefaultLanguageCatalogs()
  });
  const message = formatLanguagePackCompletenessIssues(result);
  if (result.issues.length > 0) {
    console.error(message);
    process.exitCode = 1;
    return;
  }
  console.log(message);
}

void main().catch((error) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
