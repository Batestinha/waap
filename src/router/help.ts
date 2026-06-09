import type { CommandRouter } from './commandRouter';

const ADMIN_COMMANDS = [
  '/om new-subowner',
  '/so list|revoke|audit',
  '/gm discover|add-group|new-scope|attach|detach|mode|health|leave',
  '/fm list|enable|disable|config|status|test|explain',
  '/pm roles|grant|revoke|matrix|who-can|why|simulate'
];

const GROUP_COMMANDS = [
  '/poll create|close|results|cancel',
  '/event plan|create|list|cancel|calendar|export-ics',
  '/gallery link|unlink|status|upload|albums|approve',
  '/mod warn|remove|revoke-invite|lock|unlock|info-lock|approve-join|reject-join',
  '/tag list|assign|revoke|search'
];

const SYSTEM_COMMANDS = [
  '/claim 123456789',
  '/whoami'
];

export function registerHelpCommand(router: CommandRouter): void {
  router.register('help', '*', { plane: 'system', interaction: 'either_same_chat' }, async () => ({
    handled: true,
    text: ['Bot administration', ...ADMIN_COMMANDS, '', 'Group operations', ...GROUP_COMMANDS, '', 'System', ...SYSTEM_COMMANDS].join('\n')
  }));
}
