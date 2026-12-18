/**
 * Core API 0.3.103: a setting, field, action or section that only works together with other plugins names them in
 * `requires` (plugin ids). The console then shows "Needs <plugin>" beside it, and while one of them is not installed,
 * or is turned off in the Bot Profile being edited, draws it greyed out with the reason and a link to turn that plugin
 * on. It is a hint for operators only: saved values are kept, and the plugin still decides at run time what to do
 * without the other plugin.
 *
 * Accepted on console-view fields, actions and form, structured-list and actions blocks (console-view.ts), on
 * structured-list fields, sections and stages (structured-list.ts) and on manifest controls' `ui` (controls-types.ts).
 */
export const PLUGIN_REQUIRES_LIMIT = 4;
const PLUGIN_ID = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+$/;

/** Reads a `requires` value: undefined when absent; throws with `where` when it is not a short list of plugin ids. */
export function parsePluginRequires(value: unknown, where: string): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || !value.length || value.length > PLUGIN_REQUIRES_LIMIT) {
    throw new Error(`${where}.requires must list 1 to ${PLUGIN_REQUIRES_LIMIT} plugin ids`);
  }
  const ids = value.map((id, index) => {
    if (typeof id !== 'string' || !PLUGIN_ID.test(id)) throw new Error(`${where}.requires[${index}] must be a plugin id`);
    return id;
  });
  if (new Set(ids).size !== ids.length) throw new Error(`${where}.requires names a plugin twice`);
  return ids;
}

/** One plugin as the console sees it for a Bot Profile. */
export interface PluginRequirementState {
  pluginId: string;
  name: string;
  installed: boolean;
  /** Turned on in the Bot Profile (itself or inherited). */
  enabled: boolean;
}

export interface PluginRequirement {
  pluginId: string;
  name: string;
  status: 'available' | 'off' | 'missing';
}

/** Each required plugin with its status; an unknown plugin counts as missing. */
export function pluginRequirements(
  requires: readonly string[] | undefined,
  states: ReadonlyMap<string, PluginRequirementState>
): PluginRequirement[] {
  return (requires ?? []).map(pluginId => {
    const state = states.get(pluginId);
    if (!state?.installed) return { pluginId, name: state?.name ?? pluginId, status: 'missing' as const };
    return { pluginId, name: state.name, status: state.enabled ? 'available' as const : 'off' as const };
  });
}

/** The reason line for unmet requirements, or undefined when every required plugin is available. */
export function pluginRequirementReason(requirements: readonly PluginRequirement[]): string | undefined {
  const names = (status: PluginRequirement['status']) => requirements.filter(row => row.status === status).map(row => row.name);
  const list = (items: string[]) => items.length < 2 ? items.join('') : `${items.slice(0, -1).join(', ')} and ${items.at(-1)}`;
  const off = names('off');
  const missing = names('missing');
  const parts = [
    ...(off.length ? [`${list(off)} ${off.length === 1 ? 'is' : 'are'} turned off in this Bot Profile`] : []),
    ...(missing.length ? [`${list(missing)} ${missing.length === 1 ? 'is' : 'are'} not installed`] : [])
  ];
  return parts.length ? `${parts.join('; ')}.` : undefined;
}
