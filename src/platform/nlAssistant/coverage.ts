import type { RegisteredCommand } from '../../adminBot/router/commandRouter';
import type { ControlDescriptor } from '../operatorConsole/controlCatalog/types';
import type { PluginManifest } from '../pluginRuntime/manifest';

export interface AssistantCoverageInput {
  commands: RegisteredCommand[];
  manifests: PluginManifest[];
  controls?: readonly ControlDescriptor[] | undefined;
  requirePluginMetadata?: boolean | undefined;
  requirePluginCommandMetadata?: boolean | undefined;
  requireConfigControls?: boolean | undefined;
}

export function assistantCoverageIssues(input: AssistantCoverageInput): string[] {
  const issues: string[] = [];
  const manifestsById = new Map(input.manifests.map((manifest) => [manifest.pluginId, manifest]));
  const controlsByPlugin = controlsByPluginId(input.controls ?? []);

  for (const manifest of input.manifests) {
    if (input.requirePluginMetadata && !serviceOnlyManifest(manifest) && !manifest.assistant?.summary?.trim()) {
      issues.push(`${manifest.pluginId} is missing assistant.summary metadata.`);
    }
    for (const workflow of manifest.assistant?.workflows ?? []) {
      for (const command of workflow.commands) {
        if (!manifest.commands.includes(command)) {
          issues.push(`${manifest.pluginId} assistant workflow ${workflow.intent} references undeclared command ${command}.`);
        }
      }
    }
    if (input.requireConfigControls && hasConfigDefaults(manifest) && !controlsByPlugin.has(manifest.pluginId)) {
      issues.push(`${manifest.pluginId} has config defaults but no assistant-readable plugin controls.`);
    }
  }

  for (const command of input.commands) {
    const pluginId = command.metadata.pluginId;
    if (!pluginId) {
      continue;
    }
    if (!manifestsById.has(pluginId)) {
      issues.push(`${formatRegisteredCommand(command)} references unknown plugin ${pluginId}.`);
      continue;
    }
    if (input.requirePluginCommandMetadata && !command.metadata.assistant && !command.metadata.help) {
      issues.push(`${formatRegisteredCommand(command)} is missing assistant command metadata or help metadata.`);
    }
  }

  return issues;
}

export function assertAssistantCoverage(input: AssistantCoverageInput): void {
  const issues = assistantCoverageIssues(input);
  if (issues.length > 0) {
    throw new Error(`Assistant coverage problems:\n${issues.map((issue) => `- ${issue}`).join('\n')}`);
  }
}

function controlsByPluginId(controls: readonly ControlDescriptor[]): Map<string, ControlDescriptor[]> {
  const byPlugin = new Map<string, ControlDescriptor[]>();
  for (const control of controls) {
    if (control.storage.kind !== 'plugin-profile-config') {
      continue;
    }
    const existing = byPlugin.get(control.storage.pluginId) ?? [];
    existing.push(control);
    byPlugin.set(control.storage.pluginId, existing);
  }
  return byPlugin;
}

function hasConfigDefaults(manifest: PluginManifest): boolean {
  const parsed = manifest.configSchema.safeParse({});
  if (!parsed.success || !parsed.data || typeof parsed.data !== 'object' || Array.isArray(parsed.data)) {
    return false;
  }
  return Object.keys(parsed.data as Record<string, unknown>).length > 0;
}

function serviceOnlyManifest(manifest: PluginManifest): boolean {
  return manifest.commands.length === 0
    && (manifest.eventSubscriptions ?? []).length === 0
    && (manifest.services ?? []).length > 0;
}

function formatRegisteredCommand(command: RegisteredCommand): string {
  return command.subcommand === '*' ? `/${command.namespace}` : `/${command.namespace} ${command.subcommand}`;
}
