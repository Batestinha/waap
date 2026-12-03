/**
 * Core API 0.3.59: the operator's own bots.
 *
 * Every WhatsApp account this WABP installation runs as a bot, so a plugin can tell its operator's bots from
 * people: another bot in a group is no newcomer, and a bot that is an admin is no person who is one. Stopped bots
 * and bots outside a crew are listed too; an account that has never been linked has no WhatsApp identity and is not.
 *
 * It is a fact, not a permission: being listed gives a bot nothing. What it means is the plugin's decision.
 */
export interface PluginOperatorBot {
  identityId: string;
  /** Every WhatsApp address known for it, in its phone-number and LID forms. */
  wids: string[];
  displayName?: string | undefined;
  /** The bot this plugin runtime runs on. */
  current: boolean;
  /** The operator wants it running and its WhatsApp session is ready. */
  running: boolean;
}

/**
 * All of them, or an error: a list that could be missing a bot is never returned. Treat a failure, and a host
 * without this method, as "not known", and then do nothing that would be wrong for a bot.
 */
export type PluginGetOperatorBots = () => Promise<PluginOperatorBot[]>;
