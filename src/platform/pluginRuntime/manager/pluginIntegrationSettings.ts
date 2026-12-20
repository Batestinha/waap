import { isDeepStrictEqual } from 'node:util';
import type { PluginManifest } from '../manifest';
import { satisfiesSemverRange } from '../semver';
import type { ControlDescriptor } from '../../../../packages/plugin-sdk/src/controls-types';

export type IntegrationManifest = Pick<PluginManifest, 'dependencies' | 'integrations' | 'version'> & { name: string; services?: PluginManifest['services'] };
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
      return control?.storage.kind === 'plugin-profile-config' && control.storage.pluginId === feature.settingsOwner;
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

/**
 * Core API 0.3.73: the other plugins' text variable sets a plugin's texts may offer (integration-text.ts): those of the
 * peers it declares (dependencies and integrations) whose installed version satisfies the declared range. `available`
 * says whether the peer is enabled in the scope; the console shows an unavailable set's variables greyed out.
 */
export interface PluginTextVariableSetOffer {
  id: string;
  label: string;
  description?: string | undefined;
  context: string;
  providerPluginId: string;
  providerName: string;
  serviceId: string;
  method: string;
  available: boolean;
  variables: Array<Record<string, unknown> & { token: string; label: string; optional: true }>;
}

export function pluginTextVariableSets(input: {
  pluginId: string;
  manifests: ReadonlyMap<string, IntegrationManifest>;
  enabledPluginIds: ReadonlySet<string>;
}): PluginTextVariableSetOffer[] {
  const manifest = input.manifests.get(input.pluginId);
  if (!manifest) return [];
  const offers: PluginTextVariableSetOffer[] = [];
  const seen = new Set<string>();
  for (const row of relationships(manifest)) {
    const peer = input.manifests.get(row.pluginId);
    if (!peer || seen.has(row.pluginId) || !satisfiesSemverRange(peer.version, row.versionRange)) continue;
    seen.add(row.pluginId);
    for (const service of peer.services ?? []) {
      for (const set of service.textVariableSets ?? []) {
        offers.push({
          id: set.id, label: set.label, ...(set.description ? { description: set.description } : {}), context: set.context,
          providerPluginId: row.pluginId, providerName: peer.name, serviceId: service.serviceId, method: set.method,
          available: input.enabledPluginIds.has(row.pluginId),
          variables: set.variables.map(variable => ({ ...variable, optional: true as const }))
        });
      }
    }
  }
  return offers;
}
