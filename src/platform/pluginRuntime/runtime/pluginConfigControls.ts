import type { PluginManifest } from '../manifest';
import type { ControlDescriptor } from '../../../../packages/plugin-sdk/src/controls-types';

// Keyed by the actual loaded manifest: a removed or replaced package cannot
// supply controls for a different installation with the same plugin id.
const loadedControls = new WeakMap<PluginManifest, readonly ControlDescriptor[]>();

export function registerPluginConfigControls(manifest: PluginManifest, controls: readonly ControlDescriptor[]): void {
  loadedControls.set(manifest, controls.filter(control =>
    control.storage.kind === 'plugin-profile-config' && control.storage.pluginId === manifest.pluginId)
    .sort((left, right) => left.order - right.order || left.id.localeCompare(right.id)));
}

export function pluginConfigControls(manifest: PluginManifest): readonly ControlDescriptor[] {
  return loadedControls.get(manifest) ?? [];
}
