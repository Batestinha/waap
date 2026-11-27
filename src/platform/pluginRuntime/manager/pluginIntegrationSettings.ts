import { isDeepStrictEqual } from 'node:util';
import type { PluginManifest } from '../manifest';
import { satisfiesSemverRange } from '../semver';
import type { ControlDescriptor } from '../../../../packages/plugin-sdk/src/controls-types';

export type IntegrationManifest = Pick<PluginManifest, 'dependencies' | 'integrations' | 'version'> & { name: string };
type IntegrationStatus = 'missing' | 'incompatible' | 'disabled' | 'compatible';

export interface PluginIntegrationSection {
  id: string;
  title: string;
  peer: string;
  controlIds: string[];
  features: Array<{ id: string; required: boolean; status: IntegrationStatus }>;
}

function relationships(manifest: IntegrationManifest) {
  return [
    ...(manifest.dependencies ?? []).map(row => ({ ...row, required: !row.optional })),
    ...(manifest.integrations ?? []).map(row => ({ ...row, required: false }))
  ];
}

export function pluginIntegrationSections(input: {
  pluginId: string;
  manifests: ReadonlyMap<string, IntegrationManifest>;
  controls: ControlDescriptor[];
}): PluginIntegrationSection[] {
  const manifest = input.manifests.get(input.pluginId);
  if (!manifest) return [];
  const controls = new Map(input.controls.map(control => [control.id, control]));
  const sections = new Map<string, PluginIntegrationSection>();
  for (const row of relationships(manifest)) {
    const feature = row.feature;
    if (!feature) continue;
    const peer = input.manifests.get(row.pluginId);
    if (feature.settingsOwner !== input.pluginId && (!feature.shared || !peer
      || !relationships(peer).some(other => other.pluginId === input.pluginId
        && isDeepStrictEqual(other.feature, feature)))) continue;
    const ids = feature.controlIds.filter(id => {
      const control = controls.get(id);
      return control?.storage.kind === 'plugin-scope-config' && control.storage.pluginId === feature.settingsOwner;
    });
    if (!ids.length) continue;
    const section = sections.get(row.pluginId) ?? {
      id: `integration-${row.pluginId}`, title: peer?.name ?? row.pluginId, peer: row.pluginId, controlIds: [], features: []
    };
    const status = !peer ? 'missing' : satisfiesSemverRange(peer.version, row.versionRange) ? 'compatible' : 'incompatible';
    section.features.push({ id: feature.id, required: row.required, status });
    section.controlIds = [...new Set([...section.controlIds, ...ids])];
    sections.set(row.pluginId, section);
  }
  return [...sections.values()];
}
