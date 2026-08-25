import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { RegisteredCommand } from './commandRouter';

export function assertHelpCoverage(commands: RegisteredCommand[], manifests: PluginManifest[]): void {
  const manifestsByPlugin = new Map(manifests.map((manifest) => [manifest.pluginId, manifest]));
  const manifestCommandsByPlugin = new Map<string, Set<string>>();
  for (const manifest of manifests) {
    manifestCommandsByPlugin.set(manifest.pluginId, new Set(manifest.commands.map(normalizeCommandUsage)));
  }

  const visibleHelpCommands = new Map<string, RegisteredCommand>();
  for (const command of commands) {
    if (command.metadata.help && !command.metadata.help.hidden) {
      visibleHelpCommands.set(normalizeCommandUsage(formatCommand(command)), command);
    }
  }

  const problems: string[] = [];
  for (const manifest of manifests) {
    validateManifestHelp(manifest, problems);
  }

  for (const command of commands) {
    if (!command.metadata.help) {
      problems.push(`${formatCommand(command)} is registered without help metadata.`);
    } else if (!discoverableFeatureId(command, manifestsByPlugin.get(command.metadata.pluginId ?? ''))) {
      problems.push(`${formatCommand(command)} does not belong to a discoverable help feature.`);
    }

    if (!command.metadata.pluginId) {
      continue;
    }

    const registeredUsage = normalizeCommandUsage(formatCommand(command));
    if (!command.metadata.help || command.metadata.help.hidden) {
      problems.push(`${formatCommand(command)} is a plugin command but has no visible help metadata.`);
    }

    const manifestCommands = manifestCommandsByPlugin.get(command.metadata.pluginId);
    if (!manifestCommands) {
      problems.push(`${registeredUsage} references unknown plugin manifest ${command.metadata.pluginId}.`);
      continue;
    }

    if (!command.dynamicAliasOwner && !manifestCommands.has(registeredUsage)) {
      problems.push(`${registeredUsage} is registered for ${command.metadata.pluginId} but is missing from its plugin manifest.`);
    }

    const manifest = manifestsByPlugin.get(command.metadata.pluginId);
    if (manifest && command.metadata.help && !command.dynamicAliasOwner) {
      validatePluginCommandHelp(command, manifest, registeredUsage, problems);
    }
  }

  for (const manifest of manifests) {
    for (const commandUsage of manifest.commands.map(normalizeCommandUsage)) {
      const command = visibleHelpCommands.get(commandUsage);
      if (!command) {
        problems.push(`${commandUsage} is declared by ${manifest.pluginId} but is not registered with visible help metadata.`);
        continue;
      }
      if (command.metadata.pluginId !== manifest.pluginId) {
        problems.push(
          `${commandUsage} is declared by ${manifest.pluginId} but registered for ${command.metadata.pluginId ?? 'no plugin'}.`
        );
      }
    }
  }

  if (problems.length > 0) {
    throw new Error(`Help coverage is stale:\n${problems.map((problem) => `- ${problem}`).join('\n')}`);
  }
}

function validateManifestHelp(manifest: PluginManifest, problems: string[]): void {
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
  problems: string[]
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
  problems: string[]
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
