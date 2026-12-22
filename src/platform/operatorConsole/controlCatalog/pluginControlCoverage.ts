import type { BotPlugin } from '../../pluginRuntime/types';
import { flattenConfigPaths } from '../../pluginRuntime/manager/pluginOperatorConsoleMetadata';
import type { ControlDescriptor } from './types';

export interface PluginConfigInternalPath {
  pluginId: string;
  path: string;
  reason: string;
}

export interface PluginControlCoverageIssue {
  kind: 'missing-control' | 'unknown-control-path' | 'unknown-control-plugin' | 'duplicate-control' | 'duplicate-internal-path';
  pluginId: string;
  path?: string | undefined;
  controlId?: string | undefined;
  message: string;
}

export function pluginControlCoverageIssues(input: {
  plugins: BotPlugin[];
  controls: ControlDescriptor[];
  internalPaths?: PluginConfigInternalPath[] | undefined;
}): PluginControlCoverageIssue[] {
  const issues: PluginControlCoverageIssue[] = [];
  const pluginPaths = new Map(input.plugins.map((plugin) => [
    plugin.manifest.pluginId,
    new Set(flattenConfigPaths(plugin.manifest.configSchema.parse({})))
  ]));
  const seenControls = new Set<string>();
  const coveredPaths = new Set<string>();

  for (const control of input.controls) {
    if (control.storage.kind !== 'plugin-profile-config') {
      continue;
    }
    const key = `${control.storage.pluginId}:${control.storage.path}`;
    if (seenControls.has(key)) {
      issues.push({
        kind: 'duplicate-control',
        pluginId: control.storage.pluginId,
        path: control.storage.path,
        controlId: control.id,
        message: `${key} has more than one operator-console control.`
      });
    }
    seenControls.add(key);
    coveredPaths.add(key);

    const paths = pluginPaths.get(control.storage.pluginId);
    if (!paths) {
      issues.push({
        kind: 'unknown-control-plugin',
        pluginId: control.storage.pluginId,
        path: control.storage.path,
        controlId: control.id,
        message: `${control.id} references unknown plugin ${control.storage.pluginId}.`
      });
      continue;
    }
    if (!paths.has(control.storage.path)) {
      issues.push({
        kind: 'unknown-control-path',
        pluginId: control.storage.pluginId,
        path: control.storage.path,
        controlId: control.id,
        message: `${control.id} references unknown config path ${control.storage.pluginId}:${control.storage.path}.`
      });
    }
  }

  const seenInternal = new Set<string>();
  for (const entry of input.internalPaths ?? []) {
    const key = `${entry.pluginId}:${entry.path}`;
    if (seenInternal.has(key)) {
      issues.push({
        kind: 'duplicate-internal-path',
        pluginId: entry.pluginId,
        path: entry.path,
        message: `${key} has more than one internal operator-console classification.`
      });
    }
    seenInternal.add(key);
    coveredPaths.add(key);
  }

  for (const [pluginId, paths] of pluginPaths) {
    for (const path of paths) {
      const key = `${pluginId}:${path}`;
      if (!coveredPaths.has(key)) {
        issues.push({
          kind: 'missing-control',
          pluginId,
          path,
          message: `${key} is missing an operator-console control or internal classification.`
        });
      }
    }
  }

  return issues;
}
