/**
 * How a scope is set up, said for an AI writing member news (Bot News' AI drafts, Core API 0.3.74).
 *
 * Release notes describe optional features as if every community had them. Live on 12-09, every Bot News draft for
 * Topo & Maré announced the one-time /chatarchive sign-in links of WABP's own archive site, which that community does not
 * use (its archive site is a separate service). Each fact here is one plain sentence about an optional core feature in
 * the scope, and says which changes do not reach the members when the feature is off or served by something else.
 * Plugins need no fact: release evidence only lists the plugins enabled in the scope.
 */
export interface CommunitySetupSources {
  /** Which archive website the installation has: WABP's own ('native'), a separate service ('topomare'), or none. */
  archiveSite: 'native' | 'topomare' | undefined;
  /** Whether the archive website serves this scope (members get browser links). */
  archiveWebsiteServes(scopeId: string): Promise<boolean>;
  /** The AI assistant in this scope: off, only for people given access (admins, moderators), or for every member. */
  assistantAudience(scopeId: string): Promise<'off' | 'staff' | 'members'>;
}

const ARCHIVE = {
  native: "Archive website: WABP's own archive site serves this community; members send /chatarchive for a one-time sign-in link.",
  separate: "Archive website: a separate archive site serves this community, not WABP's own archive site. Changes to WABP's own archive site (its pages, its one-time /chatarchive sign-in links, signing in there) do not reach these members.",
  none: 'Archive website: none serves this community. Changes to archive websites and their sign-in links do not reach these members; history and archive files sent in WhatsApp are separate and may still reach them.'
};
const ASSISTANT = {
  members: 'AI assistant: every member of this community can ask it.',
  staff: 'AI assistant: only people given access (such as admins) can ask it here, not ordinary members. Changes to the AI assistant do not reach the members.',
  off: 'AI assistant: off in this community. Changes to the AI assistant do not reach the members.'
};

/** The facts for one scope. A fact that cannot be read is left out, never guessed. */
export async function communitySetupFacts(scopeId: string, sources: CommunitySetupSources): Promise<string[]> {
  const facts: string[] = [];
  const serves = sources.archiveSite ? await sources.archiveWebsiteServes(scopeId).catch(() => undefined) : false;
  if (serves !== undefined) facts.push(!serves ? ARCHIVE.none : sources.archiveSite === 'native' ? ARCHIVE.native : ARCHIVE.separate);
  const audience = await sources.assistantAudience(scopeId).catch(() => undefined);
  if (audience) facts.push(ASSISTANT[audience]);
  return facts;
}
