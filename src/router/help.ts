import type { CommandRouter } from './commandRouter';

const COMMANDS = [
  '/om new-subowner',
  '/claim 123456789',
  '/so list|revoke|audit',
  '/gm discover|add-group|new-scope|attach|detach|mode|health|leave',
  '/fm list|enable|disable|config|status|test|explain',
  '/pm roles|grant|revoke|matrix|who-can|why|simulate',
  '/poll create|close|results|cancel',
  '/event plan|create|list|cancel|calendar|export-ics',
  '/gallery link|unlink|status|upload|albums|approve',
  '/mod warn|remove|revoke-invite|lock|unlock|info-lock|approve-join|reject-join',
  '/tag list|assign|revoke|search',
  '/whoami'
];

export function registerHelpCommand(router: CommandRouter): void {
  router.register('help', '*', async () => ({
    handled: true,
    text: COMMANDS.join('\n')
  }));
}
