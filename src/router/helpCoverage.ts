import type { FeatureManifest } from '../features/featureManifest';
import type { RegisteredCommand } from './commandRouter';

export function assertHelpCoverage(commands: RegisteredCommand[], manifests: FeatureManifest[]): void {
  const manifestCommandsByFeature = new Map<string, Set<string>>();
  for (const manifest of manifests) {
    manifestCommandsByFeature.set(manifest.featureId, new Set(manifest.commands.map(normalizeCommandUsage)));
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

    if (!command.metadata.featureId) {
      continue;
    }

    const registeredUsage = normalizeCommandUsage(formatCommand(command));
    if (!command.metadata.help || command.metadata.help.hidden) {
      problems.push(`${formatCommand(command)} is a feature command but has no visible help metadata.`);
    }

    const manifestCommands = manifestCommandsByFeature.get(command.metadata.featureId);
    if (!manifestCommands) {
      problems.push(`${registeredUsage} references unknown feature manifest ${command.metadata.featureId}.`);
      continue;
    }

    if (!manifestCommands.has(registeredUsage)) {
      problems.push(`${registeredUsage} is registered for ${command.metadata.featureId} but is missing from its feature manifest.`);
    }
  }

  for (const manifest of manifests) {
    for (const commandUsage of manifest.commands.map(normalizeCommandUsage)) {
      const command = visibleHelpCommands.get(commandUsage);
      if (!command) {
        problems.push(`${commandUsage} is declared by ${manifest.featureId} but is not registered with visible help metadata.`);
        continue;
      }
      if (command.metadata.featureId !== manifest.featureId) {
        problems.push(
          `${commandUsage} is declared by ${manifest.featureId} but registered for ${command.metadata.featureId ?? 'no feature'}.`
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
