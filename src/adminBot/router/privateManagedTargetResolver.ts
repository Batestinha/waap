import type { PrivateManagedTargetChoice, PrivateManagedTargetSelection } from '../../../packages/plugin-sdk/src/commands';
export type { PrivateManagedTargetChoice, PrivateManagedTargetSelection } from '../../../packages/plugin-sdk/src/commands';
import type { PrismaClient } from '@prisma/client';
import type { IdentityAccessService } from '../../platform/governance/authz/accessPlanes';
import type {
  PluginScopeResolver,
  ResolvedPluginScope
} from '../../platform/pluginRuntime/runtime/pluginScopeResolver';

export interface PrivateManagedTarget {
  id: string;
  scopeId: string;
  groupId: string;
  groupWid: string;
  managementMode: 'OBSERVE' | 'ASSIST' | 'MANAGE';
  displayName: string;
  matchNames: string[];
  internalMatchIds: string[];
  /** Every available physical group behind this target; one entry unless communities collapse. */
  memberGroups?: PrivateManagedTargetGroup[] | undefined;
  /** Only the private Integration Manager registration command uses this target. */
  /** Reached through a plugin's recorded private command reach, not through membership. */
  grantedReach?: true;
}

export interface PrivateManagedTargetGroup {
  groupId: string;
  groupWid: string;
  displayName: string;
}

export interface PrivateManagedTargetListInput {
  actorIdentityId: string;
  pluginId?: string | undefined;
  collapseCommunities?: boolean | undefined;
  /**
   * A collapsed community is represented by its parent group when that group is
   * available. Without this, the representative is whichever sibling sorts first.
   */
  preferCommunityParent?: boolean | undefined;
  qualifyWithCommunity?: boolean | undefined;
  enabledFor?: ((pluginId: string, scopeId: string) => Promise<boolean>) | undefined;
  available?: ((target: PrivateManagedTarget) => Promise<boolean>) | undefined;
}

export type PrivateManagedTextTargetSelection =
  | { kind: 'selected'; target: PrivateManagedTarget; remainingText: string; matchedName: string }
  | { kind: 'ambiguous'; targets: PrivateManagedTarget[] }
  | { kind: 'none' };

export type PrivateManagedArgsTargetSelection =
  | { kind: 'selected'; target: PrivateManagedTarget; consumedArgs: number }
  | { kind: 'ambiguous'; targets: PrivateManagedTarget[]; consumedArgs: number }
  | { kind: 'none'; consumedArgs: 0 };

export class PrivateManagedTargetResolver {
  constructor(
    private readonly db: PrismaClient,
    private readonly access: Pick<IdentityAccessService, 'managedGroupTargetsForIdentityId'>,
    private readonly scopes: Pick<PluginScopeResolver, 'resolveGroupScopes'>,
    private readonly runtimeBindingId: string
  ) {}

  async list(input: PrivateManagedTargetListInput): Promise<PrivateManagedTarget[]> {
    const actorIdentityId = input.actorIdentityId.trim();
    if (!actorIdentityId) {
      return [];
    }
    const groupTargets = await this.access.managedGroupTargetsForIdentityId(actorIdentityId);
    const targets = new Map<string, PrivateManagedTarget>();
    for (const groupTarget of groupTargets) {
      const group = await this.groupRecord(groupTarget.groupWid);
      const parentChatId = group?.communityMetadata?.linkedParentChatId?.trim();
      const parent = (input.collapseCommunities || input.qualifyWithCommunity) && parentChatId
        ? await this.groupRecord(parentChatId)
        : undefined;
      const physicalDisplayName = firstNonEmpty([
        group?.displayName,
        groupTarget.displayName
      ]) ?? groupTarget.displayName;
      const displayName = input.collapseCommunities
        ? firstNonEmpty([parent?.displayName, physicalDisplayName]) ?? physicalDisplayName
        : input.qualifyWithCommunity && parent?.displayName
          ? `${physicalDisplayName} — ${parent.displayName}`
          : physicalDisplayName;
      const resolvedScopes = await this.scopes.resolveGroupScopes(groupTarget.groupWid).catch(() => []);
      const availableTargets = await this.availableTargets({
        input,
        scopes: resolvedScopes,
        logicalWid: input.collapseCommunities && parentChatId ? parentChatId : groupTarget.groupWid,
        displayName,
        matchNames: uniqueHumanNames([
          parent?.displayName,
          group?.displayName,
          groupTarget.displayName,
          ...resolvedScopes.map((scope) => scope.groupDisplayName)
        ]),
        internalMatchIds: unique([
          parentChatId,
          parent?.id,
          group?.id,
          groupTarget.groupId,
          groupTarget.groupWid,
          ...resolvedScopes.flatMap((scope) => [scope.scopeId, scope.groupId, scope.groupWid])
        ])
      });
      for (const target of availableTargets) {
        // A community can be reachable through more than one effective plugin scope. Collapse
        // sibling groups only inside that scope; merging on the parent WID alone can accidentally
        // authorize or select a different scope with the same community parent.
        const logicalKey = target.id;
        const member: PrivateManagedTargetGroup = {
          groupId: target.groupId,
          groupWid: target.groupWid,
          displayName: physicalDisplayName
        };
        const existing = targets.get(logicalKey);
        if (existing) {
          existing.matchNames = uniqueHumanNames([...existing.matchNames, ...target.matchNames]);
          existing.internalMatchIds = unique([...existing.internalMatchIds, ...target.internalMatchIds]);
          existing.memberGroups = [...(existing.memberGroups ?? []), member];
          if (input.preferCommunityParent && !parentChatId
            && logicalKey === `${target.scopeId}:${target.groupWid}` && existing.groupWid !== target.groupWid) {
            existing.groupId = target.groupId;
            existing.groupWid = target.groupWid;
            existing.managementMode = target.managementMode;
          }
          continue;
        }
        targets.set(logicalKey, { ...target, memberGroups: [member] });
      }
    }
    return [...targets.values()].sort((left, right) =>
      left.displayName.localeCompare(right.displayName) || left.id.localeCompare(right.id)
    );
  }

  private async availableTargets(input: {
    input: PrivateManagedTargetListInput;
    scopes: ResolvedPluginScope[];
    logicalWid: string;
    displayName: string;
    matchNames: string[];
    internalMatchIds: string[];
  }): Promise<PrivateManagedTarget[]> {
    const targets: PrivateManagedTarget[] = [];
    for (const scope of input.scopes) {
      if (input.input.pluginId) {
        if (!input.input.enabledFor) {
          continue;
        }
        const enabled = await input.input.enabledFor(input.input.pluginId, scope.scopeId).catch(() => false);
        if (!enabled) {
          continue;
        }
      }
      const scopeDisplayName = await this.scopeDisplayName(scope.scopeId);
      const target: PrivateManagedTarget = {
        id: `${scope.scopeId}:${input.logicalWid}`,
        scopeId: scope.scopeId,
        groupId: scope.groupId,
        groupWid: scope.groupWid,
        managementMode: scope.managementMode,
        displayName: input.displayName,
        matchNames: uniqueHumanNames([
          input.displayName,
          ...input.matchNames,
          scopeDisplayName
        ]),
        internalMatchIds: unique([
          scope.scopeId,
          scope.groupId,
          scope.groupWid,
          input.logicalWid,
          ...input.internalMatchIds
        ])
      };
      if (input.input.available && !(await input.input.available(target).catch(() => false))) {
        continue;
      }
      targets.push(target);
    }
    return targets;
  }

  private async scopeDisplayName(scopeId: string): Promise<string | undefined> {
    try {
      const scope = await this.db.botProfile.findUnique({
        where: { id: scopeId },
        select: { name: true }
      });
      return scope?.name?.trim() || undefined;
    } catch {
      return undefined;
    }
  }

  private async groupRecord(chatId: string): Promise<{
    id: string;
    chatId: string;
    displayName: string;
    communityMetadata?: { linkedParentChatId?: string | null | undefined } | null | undefined;
  } | undefined> {
    const group = await this.db.groupRegistry.findUnique({
      where: {
        runtimeBindingId_chatId: {
          runtimeBindingId: this.runtimeBindingId,
          chatId
        }
      },
      include: { communityMetadata: true }
    });
    return group ?? undefined;
  }
}

export function privateManagedTargetSelection(targets: PrivateManagedTarget[]): PrivateManagedTargetSelection {
  const labels = privateManagedTargetLabels(targets);
  return {
    choices: targets.map((target, index) => ({
      id: target.id,
      label: labels[index] ?? target.displayName,
      scopeId: target.scopeId
    }))
  };
}

export function privateManagedTargetLabels(targets: readonly PrivateManagedTarget[]): string[] {
  const counts = new Map<string, number>();
  for (const target of targets) {
    const displayKey = normalizeTargetName(target.displayName);
    counts.set(displayKey, (counts.get(displayKey) ?? 0) + 1);
  }
  const qualifierOwners = new Map<string, Set<string>>();
  for (const target of targets) {
    const displayKey = normalizeTargetName(target.displayName);
    if ((counts.get(displayKey) ?? 0) <= 1) {
      continue;
    }
    for (const name of targetQualifierCandidates(target)) {
      const qualifierKey = normalizeTargetName(name);
      const owners = qualifierOwners.get(qualifierKey) ?? new Set<string>();
      owners.add(target.id);
      qualifierOwners.set(qualifierKey, owners);
    }
  }
  const ordinals = new Map<string, number>();
  return targets.map((target) => {
    const displayKey = normalizeTargetName(target.displayName);
    if ((counts.get(displayKey) ?? 0) <= 1) {
      return target.displayName;
    }
    const qualifier = targetQualifierCandidates(target).find((name) =>
      qualifierOwners.get(normalizeTargetName(name))?.size === 1
    );
    if (qualifier) {
      return `${target.displayName} — ${qualifier}`;
    }
    const ordinal = (ordinals.get(displayKey) ?? 0) + 1;
    ordinals.set(displayKey, ordinal);
    return `${target.displayName} (${ordinal})`;
  });
}

export function matchPrivateManagedTargets(
  targets: readonly PrivateManagedTarget[],
  input: string,
  options: { includeInternalIds?: boolean | undefined } = {}
): PrivateManagedTarget[] {
  const normalized = normalizeTargetName(input);
  if (!normalized) {
    return [];
  }
  const labels = privateManagedTargetLabels(targets);
  return targets.filter((target, index) => {
    const names = [
      labels[index],
      target.displayName,
      ...target.matchNames,
      ...(options.includeInternalIds ? [target.id, ...target.internalMatchIds] : [])
    ];
    return names.some((name) => name && normalizeTargetName(name) === normalized);
  });
}

export function selectPrivateManagedTargetPrefix(
  targets: readonly PrivateManagedTarget[],
  text: string
): PrivateManagedTextTargetSelection {
  const trimmed = text.trim();
  if (!trimmed) {
    return { kind: 'none' };
  }
  const labels = privateManagedTargetLabels(targets);
  const candidates = targets.flatMap((target, index) => uniqueHumanNames([
    labels[index],
    target.displayName,
    ...target.matchNames
  ]).map((name) => ({ target, name })));
  const matches = candidates
    .map((candidate) => ({ ...candidate, match: prefixMatch(trimmed, candidate.name) }))
    .filter((candidate): candidate is typeof candidate & { match: RegExpMatchArray } => Boolean(candidate.match))
    .sort((left, right) => right.match[0].length - left.match[0].length);
  const longest = matches[0]?.match[0].length;
  if (!longest) {
    return { kind: 'none' };
  }
  const longestMatches = matches.filter((candidate) => candidate.match[0].length === longest);
  const matchedTargets = uniqueBy(longestMatches, (candidate) => candidate.target.id);
  if (matchedTargets.length !== 1) {
    return { kind: 'ambiguous', targets: matchedTargets.map((candidate) => candidate.target) };
  }
  const selected = matchedTargets[0]!;
  const remainingText = trimmed
    .slice(selected.match[0].length)
    .replace(/^[\s,:-]+/, '')
    .trim();
  return {
    kind: 'selected',
    target: selected.target,
    remainingText,
    matchedName: selected.name
  };
}

export function selectPrivateManagedTargetArgs(
  targets: readonly PrivateManagedTarget[],
  args: readonly string[],
  position: number
): PrivateManagedArgsTargetSelection {
  let best: PrivateManagedArgsTargetSelection = { kind: 'none', consumedArgs: 0 };
  for (let count = 1; position + count <= args.length; count += 1) {
    const matches = matchPrivateManagedTargets(
      targets,
      args.slice(position, position + count).join(' '),
      { includeInternalIds: true }
    );
    if (matches.length === 1) {
      best = { kind: 'selected', target: matches[0]!, consumedArgs: count };
    } else if (matches.length > 1) {
      best = { kind: 'ambiguous', targets: matches, consumedArgs: count };
    }
  }
  return best;
}

function prefixMatch(text: string, name: string): RegExpMatchArray | null {
  const pattern = escapeRegExp(name.trim()).replace(/\s+/g, '\\s+');
  return text.match(new RegExp(`^${pattern}(?=$|[\\s,:-])`, 'iu'));
}

function normalizeTargetName(value: string): string {
  return value.trim().replace(/\s+/g, ' ').toLocaleLowerCase();
}

function targetQualifierCandidates(target: PrivateManagedTarget): string[] {
  const displayKey = normalizeTargetName(target.displayName);
  return uniqueHumanNames(target.matchNames).filter((name) =>
    normalizeTargetName(name) !== displayKey
  );
}

function uniqueHumanNames(values: Array<string | null | undefined>): string[] {
  return unique(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)));
}

function firstNonEmpty(values: Array<string | null | undefined>): string | undefined {
  return values.map((value) => value?.trim()).find((value): value is string => Boolean(value));
}

function unique<T>(values: Array<T | null | undefined>): T[] {
  return [...new Set(values.filter((value): value is T => value !== undefined && value !== null))];
}

function uniqueBy<T>(values: T[], keyFor: (value: T) => string): T[] {
  const seen = new Set<string>();
  return values.filter((value) => {
    const key = keyFor(value);
    if (seen.has(key)) {
      return false;
    }
    seen.add(key);
    return true;
  });
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}
