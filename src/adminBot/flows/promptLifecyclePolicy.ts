/** Navigation is disposable; only an actual workflow should announce expiry. */
export const HELP_NAVIGATION_PROMPT_PURPOSE = 'core.help.navigation';

export function silentlyExpires(purpose: string): boolean {
  return purpose === HELP_NAVIGATION_PROMPT_PURPOSE;
}
