import type { PluginManifest } from '../../platform/pluginRuntime/manifest';
import type { RegisteredCommand } from './commandRouter';

export function assertHelpCoverage(commands: RegisteredCommand[], manifests: PluginManifest[]): void {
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
  for (const command of commands) {
    if (!command.metadata.help) {
      problems.push(`${formatCommand(command)} is registered without help metadata.`);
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

    if (!manifestCommands.has(registeredUsage)) {
      problems.push(`${registeredUsage} is registered for ${command.metadata.pluginId} but is missing from its plugin manifest.`);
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

function formatCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}

function normalizeCommandUsage(command: string): string {
  return command.trim().replace(/\s+/g, ' ').toLowerCase();
}
