/**
 * Plugin queue priority (user 12-09: "plugins may declare that capability as well, which must come default off, and
 * the user explicitly configures if they want to give the plugin queue priority"). A plugin declares it in its manifest
 * (`queuePriority: { reason }`); an operator grants it per account in the console. Work a granted plugin starts (its
 * hooks, jobs, actions and outbox messages, told by their send origin) runs at the critical tier: it doesn't wait for
 * the pace, but it counts, so everything else slows down to make up for it. WhatsApp's stop still holds it.
 */
export const PLUGIN_QUEUE_PRIORITY_SETTING_KEY = 'transport.pluginQueuePriority';

/** Where an account's grant for one plugin is saved in the setting (the console's paths split on dots, as plugin ids do). */
export function pluginQueuePriorityPath(pluginId: string): string {
  return `granted.${pluginId}`;
}

/** Whether the saved setting grants the plugin queue priority. Anything but an explicit `true` is no. */
export function grantsPluginQueuePriority(setting: unknown, pluginId: string): boolean {
  let current: unknown = setting;
  for (const part of pluginQueuePriorityPath(pluginId).split('.')) {
    if (!current || typeof current !== 'object' || Array.isArray(current)) return false;
    current = (current as Record<string, unknown>)[part];
  }
  return current === true;
}
