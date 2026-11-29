/**
 * Core API 0.3.36. Host-enforced access confinements recorded by plugins.
 *
 * A restriction says: within the chats covered by the executing plugin's scope
 * and its descendant scopes, this identity reaches exactly the allowed groups of
 * one host capability, whether or not it is a member of them. The host enforces
 * it on every path of that capability and never needs the plugin's reason.
 *
 * - `chat-archive.read`: archived chats the identity may read.
 * - `private-commands` (Core API 0.3.39): the recording plugin's private commands
 *   whose `privateManagedTarget.acceptsGrantedReach` is set. The scope becomes a
 *   private target through the allowed groups, membership or not, and the bot
 *   accepts those commands from the identity in a private chat.
 */
export const HOST_ACCESS_CAPABILITIES = ['chat-archive.read', 'private-commands'] as const;
export type HostAccessCapability = (typeof HOST_ACCESS_CAPABILITIES)[number];

export function isHostAccessCapability(value: unknown): value is HostAccessCapability {
  return typeof value === 'string' && (HOST_ACCESS_CAPABILITIES as readonly string[]).includes(value);
}

/** Restrictions per identity and capability recorded in one scope. */
export const MAX_ACCESS_RESTRICTION_ALLOWED_CHATS = 256;

export interface PluginAccessRestriction {
  capability: HostAccessCapability;
  identityId: string;
  ref: string;
  /** WhatsApp chat IDs of the groups the identity still reaches inside the scope tree. */
  allowedChatIds: string[];
  startedAt: Date;
  endsAt?: Date | undefined;
}

/** The calling plugin's own active restrictions in a scope where it is enabled. */
export type PluginAccessRestrictionsForScope = (
  scopeId: string,
  filter?: { capability?: HostAccessCapability | undefined; identityId?: string | undefined }
) => Promise<PluginAccessRestriction[]>;
