import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { RegisteredCommand } from './commandRouter';

/** Problems found by the help coverage check: the host's own (core) and each plugin's, in discovery order. */
export interface HelpCoverageProblems {
  core: string[];
  plugins: Map<string, string[]>;
  all: string[];
}

type ProblemSink = { push(problem: string): void };

export function collectHelpCoverageProblems(commands: RegisteredCommand[], manifests: PluginManifest[]): HelpCoverageProblems {
  const result: HelpCoverageProblems = { core: [], plugins: new Map(), all: [] };
  const sink = (pluginId: string | undefined): ProblemSink => ({
    push(problem: string) {
      result.all.push(problem);
      if (!pluginId) { result.core.push(problem); return; }
      const list = result.plugins.get(pluginId) ?? [];
      list.push(problem);
      result.plugins.set(pluginId, list);
    }
  });
  const manifestsByPlugin = new Map(manifests.map((manifest) => [manifest.pluginId, manifest]));
  const registeredCommands = new Map(commands.map(command => [normalizeCommandUsage(formatCommand(command)), command]));

  for (const manifest of manifests) {
    validateManifestHelp(manifest, sink(manifest.pluginId));
  }

  for (const command of commands) {
    const problems = sink(command.metadata.pluginId);
    if (!command.metadata.help && !command.metadata.pluginId) {
      problems.push(`${formatCommand(command)} is registered without help metadata.`);
    } else if (command.metadata.help && !discoverableFeatureId(command, manifestsByPlugin.get(command.metadata.pluginId ?? ''))) {
      problems.push(`${formatCommand(command)} does not belong to a discoverable help feature.`);
    }

    if (!command.metadata.pluginId) {
      continue;
    }

    const registeredUsage = normalizeCommandUsage(formatCommand(command));
    const manifest = manifestsByPlugin.get(command.metadata.pluginId);
    if (!manifest) {
      problems.push(`${registeredUsage} references unknown plugin manifest ${command.metadata.pluginId}.`);
      continue;
    }

    if (command.metadata.help && !command.dynamicAliasOwner) {
      validatePluginCommandHelp(command, manifest, registeredUsage, problems);
    }
  }

  for (const manifest of manifests) {
    const problems = sink(manifest.pluginId);
    for (const commandUsage of manifest.commands.map(normalizeCommandUsage)) {
      const command = registeredCommands.get(commandUsage);
      if (!command) {
        problems.push(`${commandUsage} is declared by ${manifest.pluginId} but is not registered.`);
        continue;
      }
      if (command.metadata.pluginId !== manifest.pluginId) {
        problems.push(
          `${commandUsage} is declared by ${manifest.pluginId} but registered for ${command.metadata.pluginId ?? 'no plugin'}.`
        );
      }
    }
  }
  return result;
}

export function formatHelpCoverageProblems(problems: readonly string[]): string {
  return `Help coverage is stale:\n${problems.map((problem) => `- ${problem}`).join('\n')}`;
}

/** Strict form for tests, CI and plugin release checks: any problem, core or plugin, fails. */
export function assertHelpCoverage(commands: RegisteredCommand[], manifests: PluginManifest[]): void {
  const { all } = collectHelpCoverageProblems(commands, manifests);
  if (all.length > 0) {
    throw new Error(formatHelpCoverageProblems(all));
  }
}

function validateManifestHelp(manifest: PluginManifest, problems: ProblemSink): void {
  const help = manifest.help;
  if (!help) {
    return;
  }
  requireDefaultMessage(manifest, help.titleKey, `feature ${help.featureId} title`, problems);
  requireDefaultMessage(manifest, help.summaryKey, `feature ${help.featureId} summary`, problems);

  const topicIds = new Set<string>();
  for (const topic of help.topics ?? []) {
    if (topicIds.has(topic.topicId)) {
      problems.push(`${manifest.pluginId} declares duplicate help topic ${topic.topicId}.`);
    }
    topicIds.add(topic.topicId);
    requireDefaultMessage(manifest, topic.titleKey, `topic ${topic.topicId} title`, problems);
    requireDefaultMessage(manifest, topic.summaryKey, `topic ${topic.topicId} summary`, problems);
    for (const key of topic.instructionKeys ?? []) {
      requireDefaultMessage(manifest, key, `topic ${topic.topicId} instruction`, problems);
    }
    for (const key of topic.exampleKeys ?? []) {
      requireDefaultMessage(manifest, key, `topic ${topic.topicId} example`, problems);
    }
    for (const instruction of topic.configBooleanInstructions ?? []) {
      requireDefaultMessage(manifest, instruction.trueKey, `topic ${topic.topicId} true config instruction`, problems);
      requireDefaultMessage(manifest, instruction.falseKey, `topic ${topic.topicId} false config instruction`, problems);
    }
    for (const command of topic.commands ?? []) {
      if (!manifest.commands.some((candidate) => normalizeCommandUsage(candidate) === normalizeCommandUsage(command))) {
        problems.push(`${manifest.pluginId} help topic ${topic.topicId} references undeclared command ${command}.`);
      }
    }
  }
}

function validatePluginCommandHelp(
  command: RegisteredCommand,
  manifest: PluginManifest,
  registeredUsage: string,
  problems: ProblemSink
): void {
  const help = command.metadata.help;
  if (!help) {
    return;
  }
  requireDefaultMessage(manifest, help.descriptionKey, `${registeredUsage} description`, problems);
  if (help.titleKey) {
    requireDefaultMessage(manifest, help.titleKey, `${registeredUsage} title`, problems);
  }
  for (const key of help.exampleKeys ?? []) {
    requireDefaultMessage(manifest, key, `${registeredUsage} example`, problems);
  }

  const manifestHelp = manifest.help;
  if (manifestHelp && help.featureId && help.featureId !== manifestHelp.featureId) {
    problems.push(
      `${registeredUsage} references help feature ${help.featureId}, but ${manifest.pluginId} declares ${manifestHelp.featureId}.`
    );
  }
  if (!help.topicId) {
    return;
  }
  const topic = manifestHelp?.topics?.find((candidate) => candidate.topicId === help.topicId);
  if (!topic) {
    problems.push(`${registeredUsage} references unknown help topic ${help.topicId} for ${manifest.pluginId}.`);
    return;
  }
  if (topic.commands && !topic.commands.some((candidate) => normalizeCommandUsage(candidate) === registeredUsage)) {
    problems.push(`${registeredUsage} references help topic ${help.topicId}, but that topic does not declare the command.`);
  }
}

function discoverableFeatureId(command: RegisteredCommand, manifest: PluginManifest | undefined): string | undefined {
  const help = command.metadata.help;
  if (!help) {
    return undefined;
  }
  return normalizeFeatureId(help.featureId) ??
    normalizeFeatureId(manifest?.help?.featureId) ??
    normalizeFeatureId(command.metadata.pluginId) ??
    normalizeFeatureId(help.familyKey);
}

function requireDefaultMessage(
  manifest: PluginManifest,
  key: string,
  context: string,
  problems: ProblemSink
): void {
  if (!manifest.defaultMessages[key]?.trim()) {
    problems.push(`${manifest.pluginId} ${context} is missing default catalog string ${key}.`);
  }
}

function normalizeFeatureId(value: string | undefined): string | undefined {
  const normalized = value?.trim();
  return normalized || undefined;
}

function formatCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

function normalizeCommandUsage(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase();
}
