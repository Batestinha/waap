import { CORE_EN_MESSAGES, CORE_MESSAGE_NAMESPACE } from '../platform/i18n/defaultCatalog';
import {
  DEFAULT_OPENAI_TRANSLATION_MODEL,
  OpenAiTranslationProvider,
  generateLanguagePack,
  type LanguagePackPlaceholderMode,
  type MessageCatalog,
  type ObsoleteKeyStrategy
} from '../platform/i18n';
import { loadRuntimeEnv } from '../platform/config/env';
import { loadConfig } from '../platform/config/runtimeConfig';
import {
  BotSettingsService,
  LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY,
  OPENAI_API_KEY_SETTING_KEY
} from '../platform/settings';
import { PLUGIN_MANIFESTS } from '../platform/pluginRuntime/registry';

interface CliOptions {
  outDir?: string | undefined;
  locale?: string | undefined;
  packId?: string | undefined;
  version?: string | undefined;
  displayName?: string | undefined;
  fallbackLocale?: string | undefined;
  placeholderMode?: LanguagePackPlaceholderMode | undefined;
  obsoleteKeyStrategy?: ObsoleteKeyStrategy | undefined;
  translate: boolean;
  provider?: string | undefined;
  translationModel?: string | undefined;
  apiKeySetting?: string | undefined;
  sourceLocale?: string | undefined;
  translateExisting: boolean;
  translateStale: boolean;
  translationBatchSize?: number | undefined;
  checkTranslations: boolean;
  check: boolean;
  help: boolean;
}

async function main(): Promise<void> {
  loadRuntimeEnv();
  const args = process.argv.slice(2);
  const earlyCli = parseArgs(args, false);
  if (earlyCli.help) {
    console.log(usage());
    return;
  }
  const settings = new BotSettingsService();
  const config = loadConfig();
  const translateOnSync = await settings.getBoolean(LANGUAGE_PACK_TRANSLATE_ON_SYNC_SETTING_KEY, false);
  const cli = parseArgs(args, translateOnSync);
  if (!cli.locale || !cli.outDir) {
    throw new Error('Both --locale and --out are required.');
  }

  const result = await generateLanguagePack({
    outDir: cli.outDir,
    sourceCatalogs: collectDefaultLanguageCatalogs(),
    locale: cli.locale,
    packId: cli.packId,
    version: cli.version,
    displayName: cli.displayName,
    fallbackLocale: cli.fallbackLocale,
    placeholderMode: cli.placeholderMode,
    obsoleteKeyStrategy: cli.obsoleteKeyStrategy,
    translation: await buildTranslationOptions(cli, settings, config),
    write: !cli.check
  });

  printSummary(result.summary, cli.check);
  if (cli.check && result.summary.changed) {
    process.exitCode = 1;
  }
  if (cli.checkTranslations && hasTranslationCheckFailures(result.summary)) {
    process.exitCode = 1;
  }
}

function collectDefaultLanguageCatalogs(): Record<string, MessageCatalog> {
  const catalogs: Record<string, MessageCatalog> = {
    [CORE_MESSAGE_NAMESPACE]: CORE_EN_MESSAGES
  };
  for (const manifest of PLUGIN_MANIFESTS) {
    if (catalogs[manifest.messageNamespace]) {
      throw new Error(`Duplicate message namespace: ${manifest.messageNamespace}`);
    }
    catalogs[manifest.messageNamespace] = manifest.defaultMessages;
  }
  return catalogs;
}

function parseArgs(args: string[], translateDefault: boolean): CliOptions {
  const options: CliOptions = {
    translate: translateDefault,
    translateExisting: false,
    translateStale: false,
    checkTranslations: false,
    check: false,
    help: false
  };

  for (let index = 0; index < args.length; index += 1) {
    const raw = args[index];
    if (!raw?.startsWith('--')) {
      throw new Error(`Unexpected argument: ${raw ?? ''}`);
    }
    const [name, inlineValue] = raw.slice(2).split('=', 2);
    switch (name) {
      case 'check':
        options.check = true;
        break;
      case 'help':
        options.help = true;
        break;
      case 'out':
        options.outDir = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'locale':
        options.locale = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'pack-id':
        options.packId = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'version':
        options.version = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'display-name':
        options.displayName = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'fallback-locale':
        options.fallbackLocale = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'translate':
        options.translate = true;
        break;
      case 'no-translate':
        options.translate = false;
        break;
      case 'provider':
        options.provider = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'translation-model':
        options.translationModel = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'api-key-setting':
        options.apiKeySetting = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'source-locale':
        options.sourceLocale = inlineValue ?? readValue(args, ++index, name);
        break;
      case 'only-missing':
        options.translateExisting = false;
        options.translateStale = false;
        break;
      case 'translate-existing':
        options.translateExisting = true;
        break;
      case 'translate-stale':
        options.translateStale = true;
        break;
      case 'translation-batch-size':
        options.translationBatchSize = parsePositiveInteger(inlineValue ?? readValue(args, ++index, name), name);
        break;
      case 'check-translations':
        options.checkTranslations = true;
        break;
      case 'mode':
        options.placeholderMode = parseMode(inlineValue ?? readValue(args, ++index, name));
        break;
      case 'obsolete':
        options.obsoleteKeyStrategy = parseObsoleteStrategy(inlineValue ?? readValue(args, ++index, name));
        break;
      default:
        throw new Error(`Unknown option: --${name}`);
    }
  }

  return options;
}

async function buildTranslationOptions(cli: CliOptions, settings: BotSettingsService, config: ReturnType<typeof loadConfig>) {
  if (!cli.translate) {
    return undefined;
  }

  const provider = cli.provider ?? 'openai';
  switch (provider) {
    case 'openai': {
      const apiKeySetting = cli.apiKeySetting ?? OPENAI_API_KEY_SETTING_KEY;
      const apiKey = await settings.getSecret(apiKeySetting, config);
      if (!apiKey) {
        throw new Error(`${apiKeySetting} BotSetting is required when --translate --provider openai is used.`);
      }
      return {
        provider: new OpenAiTranslationProvider({
          apiKey,
          model: cli.translationModel ?? DEFAULT_OPENAI_TRANSLATION_MODEL
        }),
        sourceLocale: cli.sourceLocale,
        translateExisting: cli.translateExisting,
        translateStale: cli.translateStale,
        batchSize: cli.translationBatchSize
      };
    }
    default:
      throw new Error(`Unknown translation provider: ${provider}`);
  }
}

function readValue(args: string[], index: number, name: string): string {
  const value = args[index];
  if (!value || value.startsWith('--')) {
    throw new Error(`--${name} requires a value.`);
  }
  return value;
}

function parseMode(input: string): LanguagePackPlaceholderMode {
  if (input === 'empty' || input === 'source' || input === 'todo') {
    return input;
  }
  throw new Error('--mode must be empty, source, or todo.');
}

function parseObsoleteStrategy(input: string): ObsoleteKeyStrategy {
  if (input === 'keep' || input === 'prune' || input === 'file') {
    return input;
  }
  throw new Error('--obsolete must be keep, prune, or file.');
}

function parsePositiveInteger(input: string, name: string): number {
  const value = Number(input);
  if (!Number.isInteger(value) || value < 1) {
    throw new Error(`--${name} must be a positive integer.`);
  }
  return value;
}

function printSummary(summary: {
  namespaces: string[];
  addedKeys: Record<string, string[]>;
  obsoleteKeys: Record<string, string[]>;
  obsoleteNamespaces: string[];
  missingTranslationKeys: Record<string, string[]>;
  staleTranslationKeys: Record<string, string[]>;
  translatedKeys: Record<string, string[]>;
  translationFailedKeys: Record<string, string[]>;
  translationWarningKeys: Record<string, string[]>;
  changed: boolean;
}, check: boolean): void {
  const action = check ? 'checked' : 'generated';
  console.log(`Language pack ${action}.`);
  console.log(`changed=${summary.changed}`);
  console.log(`namespaces=${summary.namespaces.join(', ') || 'none'}`);
  console.log(`added=${countKeys(summary.addedKeys)}`);
  console.log(`missingTranslations=${countKeys(summary.missingTranslationKeys)}`);
  console.log(`staleTranslations=${countKeys(summary.staleTranslationKeys)}`);
  console.log(`translated=${countKeys(summary.translatedKeys)}`);
  console.log(`translationFailures=${countKeys(summary.translationFailedKeys)}`);
  console.log(`translationWarnings=${countKeys(summary.translationWarningKeys)}`);
  console.log(`obsolete=${countKeys(summary.obsoleteKeys)}`);
  if (summary.obsoleteNamespaces.length > 0) {
    console.log(`obsoleteNamespaces=${summary.obsoleteNamespaces.join(', ')}`);
  }
}

function hasTranslationCheckFailures(summary: {
  missingTranslationKeys: Record<string, string[]>;
  staleTranslationKeys: Record<string, string[]>;
  translationFailedKeys: Record<string, string[]>;
}): boolean {
  return countKeys(summary.missingTranslationKeys) > 0 ||
    countKeys(summary.staleTranslationKeys) > 0 ||
    countKeys(summary.translationFailedKeys) > 0;
}

function countKeys(record: Record<string, string[]>): number {
  return Object.values(record).reduce((sum, values) => sum + values.length, 0);
}

function usage(): string {
  return [
    'Usage:',
    '  npm run language-pack:generate -- --locale pt-BR --out ./language-packs/pt-BR [options]',
    '  npm run language-pack:check -- --locale pt-BR --out ./language-packs/pt-BR [options]',
    '',
    'Options:',
    '  --pack-id community.pt-br',
    '  --display-name "Portuguese (Brazil)"',
    '  --version 0.1.0',
    '  --fallback-locale pt',
    '  --mode empty|source|todo       Default: empty',
    '  --obsolete keep|prune|file     Default: keep',
    '  --translate                    Translate missing values through a provider',
    '  --no-translate                 Disable sync-time translation even if enabled in DB',
    '  --provider openai              Translation provider. Default: openai',
    '  --translation-model MODEL      Default: gpt-5.5',
    '  --api-key-setting KEY          Default: openai.apiKey',
    '  --source-locale en             Source catalog locale. Default: en',
    '  --only-missing                 Translate only missing/TODO values. Default behavior',
    '  --translate-existing           Re-translate all source keys',
    '  --translate-stale              Translate keys whose source hash changed',
    '  --translation-batch-size N     Default: 40',
    '  --check-translations           In check mode, fail on missing/stale/failed translations'
  ].join('\n');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
