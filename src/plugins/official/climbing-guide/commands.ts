import type { CommandContext, CommandResult } from '../../../adminBot/router/commandRouter';
import type { PluginCommandContext } from '../../../platform/pluginRuntime/types';
import type { PluginDatabase } from '../../../platform/pluginRuntime/runtime/pluginDatabase';
import {
  commandText,
  groupPluginCommand,
  requireOfficialCommandRuntime,
  requireScopeId
} from '../shared';
import { parseClimbingGuideConfig, type ClimbingGuideConfig } from './config';
import { parseClimbingImportDocument } from './importSchema';
import {
  catalogStats,
  findApproach,
  findCrag,
  findLine,
  importCatalog,
  listSources,
  searchCrags,
  searchLines,
  type CragSummary,
  type LineSummary
} from './store';
import {
  CLIMBING_GUIDE_DATABASE,
  CLIMBING_GUIDE_PERMISSIONS,
  CLIMBING_GUIDE_PLUGIN_ID
} from './manifest';

export function registerClimbingGuideCommands(context: PluginCommandContext): void {
  const runtime = requireOfficialCommandRuntime(context);
  const router = context.router;

  router.register('crag', 'status', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag status'
    }
  }), async (ctx) => {
    const config = parseClimbingGuideConfig(await runtime.configFor(requireScopeId(ctx)));
    const db = catalogDatabase(runtime);
    if (!db) {
      return text(ctx.t('official.climbing-guide.missingDatabase'));
    }
    const stats = catalogStats(db);
    return text([
      `enabled=${config.enabled}`,
      `sources=${stats.sources}`,
      `crags=${stats.crags}`,
      `sectors=${stats.sectors}`,
      `lines=${stats.lines}`
    ].join('\n'));
  });

  router.register('crag', 'search', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag search <name-or-area>'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db, config) => {
    const query = commandText(ctx);
    if (!query) {
      return text(ctx.t('official.climbing-guide.usageSearch'));
    }
    const results = searchCrags(db, query, config.maxResults);
    return text(results.length ? results.map((crag) => formatCragSummary(crag, config)).join('\n') : ctx.t('official.climbing-guide.noResults'));
  }));

  router.register('crag', 'info', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag info <name>'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db, config) => {
    const query = commandText(ctx);
    if (!query) {
      return text(ctx.t('official.climbing-guide.usageInfo'));
    }
    const crag = findCrag(db, query);
    return text(crag ? formatCragDetail(crag, config) : ctx.t('official.climbing-guide.noResults'));
  }));

  router.register('crag', 'source', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag source'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db) => {
    const sources = listSources(db);
    return text(sources.length
      ? sources.map((source) => `${source.kind}: ${source.name}${source.license ? ` (${source.license})` : ''}`).join('\n')
      : 'No climbing catalog sources imported.');
  }));

  router.register('crag', 'import', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.import,
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag import <json>'
    }
  }), async (ctx) => {
    const db = catalogDatabase(runtime);
    if (!db) {
      return text(ctx.t('official.climbing-guide.missingDatabase'));
    }
    const rawJson = rawAfterSubcommand(ctx);
    if (!rawJson) {
      return text(ctx.t('official.climbing-guide.usageImport'));
    }
    return importJson(ctx, db, rawJson, 'local-json');
  });

  router.register('crag', 'import-url', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.import,
    dangerous: true,
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.crag',
      usage: '/crag import-url <https-url>'
    }
  }), async (ctx) => {
    const scopeId = requireScopeId(ctx);
    const config = parseClimbingGuideConfig(await runtime.configFor(scopeId));
    if (!config.allowOnlineImports) {
      return text(ctx.t('official.climbing-guide.onlineImportsDisabled'));
    }
    const db = catalogDatabase(runtime);
    if (!db) {
      return text(ctx.t('official.climbing-guide.missingDatabase'));
    }
    const url = commandText(ctx);
    if (!isHttpsUrl(url)) {
      return text(ctx.t('official.climbing-guide.invalidUrl'));
    }
    const response = await fetch(url);
    if (!response.ok) {
      return text(`Import request failed: ${response.status} ${response.statusText}`);
    }
    const body = await response.text();
    if (Buffer.byteLength(body, 'utf8') > config.maxImportBytes) {
      return text(ctx.t('official.climbing-guide.importTooLarge'));
    }
    return importJson(ctx, db, body, `url:${url}`);
  });

  router.register('route', 'search', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.route',
      usage: '/route search <name-grade-or-area>'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db, config) => {
    const query = commandText(ctx);
    if (!query) {
      return text(ctx.t('official.climbing-guide.usageRouteSearch'));
    }
    const results = searchLines(db, query, config.maxResults);
    return text(results.length ? results.map(formatLineSummary).join('\n') : ctx.t('official.climbing-guide.noResults'));
  }));

  router.register('route', 'info', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.route',
      usage: '/route info <name>'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db, config) => {
    const query = commandText(ctx);
    if (!query) {
      return text(ctx.t('official.climbing-guide.usageRouteInfo'));
    }
    const line = findLine(db, query);
    return text(line ? formatLineDetail(line, config) : ctx.t('official.climbing-guide.noResults'));
  }));

  router.register('approach', '*', groupPluginCommand(CLIMBING_GUIDE_PLUGIN_ID, {
    permission: CLIMBING_GUIDE_PERMISSIONS.read,
    mutation: 'none',
    help: {
      familyKey: 'official.climbing-guide.help.family',
      descriptionKey: 'official.climbing-guide.help.approach',
      usage: '/approach <crag-sector-or-route>'
    }
  }), async (ctx) => withReadRuntime(ctx, runtime, async (db, config) => {
    const query = ctx.command.rawArgs.trim();
    if (!query) {
      return text(ctx.t('official.climbing-guide.usageApproach'));
    }
    const approach = findApproach(db, query);
    if (!approach) {
      return text(ctx.t('official.climbing-guide.noResults'));
    }
    return text(withAttribution(`${approach.title}\n${approach.text}`, approach.attribution, config));
  }));
}

async function withReadRuntime(
  ctx: CommandContext,
  runtime: ReturnType<typeof requireOfficialCommandRuntime>,
  operation: (db: PluginDatabase, config: ClimbingGuideConfig) => Promise<CommandResult> | CommandResult
): Promise<CommandResult> {
  const config = parseClimbingGuideConfig(await runtime.configFor(requireScopeId(ctx)));
  if (!config.enabled) {
    return text(ctx.t('official.climbing-guide.notEnabled'));
  }
  const db = catalogDatabase(runtime);
  if (!db) {
    return text(ctx.t('official.climbing-guide.missingDatabase'));
  }
  return operation(db, config);
}

function catalogDatabase(runtime: ReturnType<typeof requireOfficialCommandRuntime>): PluginDatabase | undefined {
  return runtime.databases?.open(CLIMBING_GUIDE_DATABASE);
}

function importJson(ctx: CommandContext, db: PluginDatabase, rawJson: string, origin: string): CommandResult {
  let parsed: unknown;
  try {
    parsed = JSON.parse(rawJson);
  } catch {
    return text(ctx.t('official.climbing-guide.invalidJson'));
  }
  const document = (() => {
    try {
      return parseClimbingImportDocument(parsed);
    } catch {
      return undefined;
    }
  })();
  if (!document) {
    return text(ctx.t('official.climbing-guide.invalidJson'));
  }
  const result = importCatalog(db, document, origin);
  return text(`${ctx.t('official.climbing-guide.imported')} crags=${result.crags} sectors=${result.sectors} lines=${result.lines}`);
}

function rawAfterSubcommand(ctx: CommandContext): string {
  const raw = ctx.command.rawArgs.trim();
  const subcommand = ctx.command.subcommand;
  if (!subcommand) {
    return raw;
  }
  return raw.slice(subcommand.length).trim();
}

function formatCragSummary(crag: CragSummary, config: ClimbingGuideConfig): string {
  const place = [crag.region, crag.country].filter(Boolean).join(', ');
  const coordinates = config.showCoordinates && crag.latitude !== undefined && crag.longitude !== undefined
    ? ` ${crag.latitude.toFixed(5)},${crag.longitude.toFixed(5)}`
    : '';
  return `- ${crag.name}${place ? ` (${place})` : ''}${coordinates}`;
}

function formatCragDetail(crag: CragSummary, config: ClimbingGuideConfig): string {
  const lines = [
    crag.name,
    [crag.region, crag.country].filter(Boolean).join(', '),
    config.showCoordinates && crag.latitude !== undefined && crag.longitude !== undefined
      ? `${crag.latitude.toFixed(5)}, ${crag.longitude.toFixed(5)}`
      : '',
    crag.approach ? `Approach: ${crag.approach}` : '',
    crag.accessNotes ? `Access: ${crag.accessNotes}` : ''
  ].filter(Boolean);
  return withAttribution(lines.join('\n'), crag.attribution, config);
}

function formatLineSummary(line: LineSummary): string {
  return `- ${line.name}${line.grade ? ` ${line.grade}` : ''} (${line.kind}, ${line.cragName} / ${line.sectorName})`;
}

function formatLineDetail(line: LineSummary, config: ClimbingGuideConfig): string {
  const lines = [
    `${line.name}${line.grade ? ` ${line.grade}` : ''}`,
    `${line.kind} at ${line.cragName} / ${line.sectorName}`,
    line.description ? `Description: ${line.description}` : '',
    line.approach ? `Approach: ${line.approach}` : ''
  ].filter(Boolean);
  return withAttribution(lines.join('\n'), line.attribution, config);
}

function withAttribution(textValue: string, attribution: string | undefined, config: ClimbingGuideConfig): string {
  return attribution && config.attributionFooter ? `${textValue}\nSource: ${attribution}` : textValue;
}

function isHttpsUrl(value: string): boolean {
  try {
    return new URL(value).protocol === 'https:';
  } catch {
    return false;
  }
}

function text(value: string): CommandResult {
  return { handled: true, text: value };
}
