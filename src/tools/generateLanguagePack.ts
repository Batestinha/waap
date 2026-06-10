import { CORE_EN_MESSAGES, CORE_MESSAGE_NAMESPACE } from '../core/i18n/defaultCatalog';
import {
  generateLanguagePack,
  type LanguagePackPlaceholderMode,
  type MessageCatalog,
  type ObsoleteKeyStrategy
} from '../core/i18n';
import { PLUGIN_MANIFESTS } from '../plugins/pluginRegistry';

interface CliOptions {
  outDir?: string | undefined;
  locale?: string | undefined;
  packId?: string | undefined;
  version?: string | undefined;
  displayName?: string | undefined;
  fallbackLocale?: string | undefined;
  placeholderMode?: LanguagePackPlaceholderMode | undefined;
  obsoleteKeyStrategy?: ObsoleteKeyStrategy | undefined;
  check: boolean;
  help: boolean;
}

async function main(): Promise<void> {
  const cli = parseArgs(process.argv.slice(2));
  if (cli.help) {
    console.log(usage());
    return;
  }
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
    write: !cli.check
  });

  printSummary(result.summary, cli.check);
  if (cli.check && result.summary.changed) {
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

function parseArgs(args: string[]): CliOptions {
  const options: CliOptions = {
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

function printSummary(summary: {
  namespaces: string[];
  addedKeys: Record<string, string[]>;
  obsoleteKeys: Record<string, string[]>;
  obsoleteNamespaces: string[];
  missingTranslationKeys: Record<string, string[]>;
  changed: boolean;
}, check: boolean): void {
  const action = check ? 'checked' : 'generated';
  console.log(`Language pack ${action}.`);
  console.log(`changed=${summary.changed}`);
  console.log(`namespaces=${summary.namespaces.join(', ') || 'none'}`);
  console.log(`added=${countKeys(summary.addedKeys)}`);
  console.log(`missingTranslations=${countKeys(summary.missingTranslationKeys)}`);
  console.log(`obsolete=${countKeys(summary.obsoleteKeys)}`);
  if (summary.obsoleteNamespaces.length > 0) {
    console.log(`obsoleteNamespaces=${summary.obsoleteNamespaces.join(', ')}`);
  }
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
    '  --obsolete keep|prune|file     Default: keep'
  ].join('\n');
}

main().catch((error: unknown) => {
  console.error(error instanceof Error ? error.message : String(error));
  process.exitCode = 1;
});
