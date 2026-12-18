import type { TemplateFragment, TemplateMentionReference } from './templates-v2';
import type { StableIdentityAddressResolution } from './identity';
import type { PluginCoveredGroup } from './hook-plugin';

export interface TemplateGroupMention { groupJid: string; groupSubject: string }
export interface TemplateMessageMentions {
  /** New rendered bodies opt into atomic, page-local mention splitting. Absent on legacy queued payloads. */
  inlineMentions?: boolean | undefined;
  mentionedWids?: string[] | undefined;
  mentionAll?: boolean | undefined;
  groupMentions?: TemplateGroupMention[] | undefined;
}
export interface ResolvedTemplateSegment extends TemplateMessageMentions { text: string; atomic?: boolean | undefined }
export interface ResolvedTemplateMessage extends TemplateMessageMentions { text: string }
export type TemplateMentionResolver = (reference: Exclude<TemplateMentionReference, { kind: 'all' }>) => Promise<ResolvedTemplateSegment[] | undefined>;

export interface PluginTemplateMentionContext {
  unitId?: string | undefined;
  profileId?: string | undefined;
  resolveStableIdentityById?: ((id: string) => Promise<StableIdentityAddressResolution>) | undefined;
  resolveIdentityAddress?: ((wid: string) => Promise<StableIdentityAddressResolution>) | undefined;
  coveredGroupsForScope?: ((scopeId: string) => Promise<PluginCoveredGroup[]>) | undefined;
  currentMemberIdentityIdsForScope?: ((scopeId: string) => Promise<string[]>) | undefined;
}
export interface TemplatePersonTarget { identityId?: string | undefined; wid?: string | undefined }

/** Shared plugin-side resolver. The host remains the authority for identities and scope coverage. */
export async function resolvePluginTemplateMentions(fragment: TemplateFragment, input: {
  context: PluginTemplateMentionContext;
  chatId: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  /** Logical source group for a body delivered privately, such as a history caption. */
  currentGroupId?: string | undefined;
  targets?: Readonly<Record<string, readonly TemplatePersonTarget[] | undefined>> | undefined;
}): Promise<ResolvedTemplateSegment[]> {
  let groups: Promise<PluginCoveredGroup[]> | undefined;
  let members: Promise<string[]> | undefined;
  const person = async (target: TemplatePersonTarget): Promise<ResolvedTemplateSegment> => {
    const resolved = target.identityId && input.context.resolveStableIdentityById
      ? await input.context.resolveStableIdentityById(target.identityId)
      : target.wid && input.context.resolveIdentityAddress ? await input.context.resolveIdentityAddress(target.wid) : undefined;
    if (!resolved?.mentionWid) throw new Error('Mention identity cannot be resolved.');
    return { text: `@${resolved.mentionWid.split('@')[0]}`, mentionedWids: [resolved.mentionWid], atomic: true };
  };
  const segments = await resolveTemplateMentions(fragment, { chatId: input.chatId, resolve: async reference => {
    if (reference.kind === 'person') {
      if (input.context.currentMemberIdentityIdsForScope) {
        members ??= input.context.currentMemberIdentityIdsForScope(input.scopeId);
        if (!(await members).includes(reference.id)) throw new Error('Mentioned person is no longer available in this scope.');
      }
      return [await person({ identityId: reference.id })];
    }
    if (reference.kind === 'group' || reference.id === 'currentGroup') {
      groups ??= input.context.coveredGroupsForScope?.(input.scopeId) ?? Promise.resolve([]);
      const groupId = reference.kind === 'group' ? reference.id : input.currentGroupId ?? input.chatId;
      const group = (await groups).find(candidate => candidate.groupWid === groupId);
      if (!group) throw new Error('Mentioned group is no longer available in this scope.');
      const subject = group.groupDisplayName || group.groupWid;
      return [{ text: `@${group.groupWid}`, groupMentions: [{ groupJid: group.groupWid, groupSubject: subject }], atomic: true }];
    }
    const targets = input.targets?.[reference.id];
    if (!targets) throw new Error(`Dynamic mention target ${reference.id} is unavailable.`);
    const unique = new Set<string>();
    const result: ResolvedTemplateSegment[] = [];
    for (const target of targets) {
      const item = await person(target);
      const key = item.mentionedWids![0]!;
      if (unique.has(key)) continue;
      unique.add(key);
      if (result.length) result.push({ text: ' ' });
      result.push(item);
    }
    return result;
  } });
  return segments.map(segment => segment.mentionedWids?.length || segment.mentionAll || segment.groupMentions?.length
    ? { ...segment, inlineMentions: true } : segment);
}

/** Resolve only surviving fragments, then freeze the resulting text and metadata together. */
export async function resolveTemplateMentions(
  fragment: TemplateFragment,
  context: { chatId: string; resolve: TemplateMentionResolver }
): Promise<ResolvedTemplateSegment[]> {
  const cache = new Map<string, ResolvedTemplateSegment[]>();
  const result: ResolvedTemplateSegment[] = [];
  for (const segment of fragment.segments) {
    if (segment.kind === 'text') { result.push({ text: segment.text }); continue; }
    const reference = segment.reference;
    if (reference.kind === 'all') {
      if (!context.chatId.endsWith('@g.us')) throw new Error('Mentioning all members requires a group destination.');
      result.push({ text: '@all', mentionAll: true, atomic: true }); continue;
    }
    const key = `${reference.kind}:${reference.id}`;
    let resolved = cache.get(key);
    if (!resolved) {
      resolved = await context.resolve(reference);
      if (!resolved || (reference.kind !== 'target' && resolved.length === 0)) throw new Error(`Mention target is unavailable: ${reference.label ?? reference.id}`);
      for (const item of resolved) {
        if (item.mentionAll && !context.chatId.endsWith('@g.us')) throw new Error('Mentioning all members requires a group destination.');
        if (item.mentionedWids?.some(wid => !/^\d+@(c\.us|s\.whatsapp\.net|lid)$/u.test(wid))) throw new Error('Invalid person mention address.');
        if (item.groupMentions?.some(group => !group.groupJid.endsWith('@g.us') || !group.groupSubject.trim())) throw new Error('Invalid group mention.');
      }
      cache.set(key, resolved);
    }
    result.push(...resolved.map(item => ({ ...item, atomic: true })));
  }
  return result;
}

export function combineResolvedTemplate(segments: readonly ResolvedTemplateSegment[]): ResolvedTemplateMessage {
  const people = new Set<string>();
  const groups = new Map<string, TemplateGroupMention>();
  let mentionAll = false;
  let inlineMentions = false;
  for (const segment of segments) {
    segment.mentionedWids?.forEach(wid => people.add(wid));
    segment.groupMentions?.forEach(group => groups.set(group.groupJid, group));
    mentionAll ||= segment.mentionAll === true;
    inlineMentions ||= segment.inlineMentions === true;
  }
  return {
    text: segments.map(segment => segment.text).join(''),
    ...(inlineMentions ? { inlineMentions: true } : {}),
    ...(people.size ? { mentionedWids: [...people].sort() } : {}),
    ...(mentionAll ? { mentionAll: true } : {}),
    ...(groups.size ? { groupMentions: [...groups.values()].sort((left, right) => left.groupJid.localeCompare(right.groupJid)) } : {})
  };
}

/** Page-local recipient metadata; an atomic mention can never straddle two pages. */
export function paginateResolvedTemplate(segments: readonly ResolvedTemplateSegment[], limit = 3500): ResolvedTemplateMessage[] {
  if (!Number.isSafeInteger(limit) || limit < 1) throw new Error('Message length must be a positive integer.');
  const pages: ResolvedTemplateMessage[] = [];
  let page: ResolvedTemplateSegment[] = [];
  let length = 0;
  const flush = () => { if (page.length) pages.push(combineResolvedTemplate(page)); page = []; length = 0; };
  for (const segment of segments) {
    const points = Array.from(segment.text);
    if (segment.atomic || segment.mentionedWids?.length || segment.mentionAll || segment.groupMentions?.length) {
      if (points.length > limit) throw new Error('A mention exceeds the message length limit.');
      if (length + points.length > limit) flush();
      page.push(segment); length += points.length; continue;
    }
    let offset = 0;
    while (offset < points.length) {
      if (length === limit) flush();
      let count = Math.min(limit - length, points.length - offset);
      if (offset + count < points.length) {
        const candidate = points.slice(offset, offset + count).join('');
        const boundary = candidate.search(/\s+\S*$/u);
        if (boundary > candidate.length / 2) count = Array.from(candidate.slice(0, boundary + 1)).length;
      }
      page.push({ text: points.slice(offset, offset + count).join('') }); length += count; offset += count;
    }
  }
  flush();
  return pages;
}
