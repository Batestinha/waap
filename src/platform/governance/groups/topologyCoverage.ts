import { EnrollmentStatus, ManagementMode, type PrismaClient } from '@prisma/client';

/**
 * Derived scope coverage: a group WhatsApp links below a root may be covered by
 * the root's explicit scopes. WABP observes the link and enforces the limits;
 * the writer that decides is either the legacy host policy or a plugin.
 */
export type TopologyCoverageOwner = 'legacy' | 'shadow' | 'plugin';

export const TOPOLOGY_COVERAGE_OWNERS: readonly TopologyCoverageOwner[] = ['legacy', 'shadow', 'plugin'];

export type TopologyCoverageTrigger = 'event' | 'child-registered' | 'discovery' | 'root-changed' | 'reconcile';

/** The most derived links one decision may request. Roots carry a handful of scopes. */
export const TOPOLOGY_COVERAGE_MAX_SCOPES = 16;
export const TOPOLOGY_COVERAGE_TIMEOUT_MS = 3_000;

export interface TopologyCoverageChild {
  id: string;
  chatId: string;
  displayName: string | null;
  enrollmentStatus: EnrollmentStatus;
  managementMode: ManagementMode;
  isCommunityAnnounce?: boolean | null | undefined;
}

export interface TopologyCoverageRoot {
  id: string;
  chatId: string;
  displayName: string | null;
  managementMode: ManagementMode;
  attachedScopes: Array<{ id: string; name: string; kind: string }>;
}

/**
 * A normalized decision. `scopeIds` is the complete desired set of derived
 * links from this root; an empty set withdraws them.
 */
export interface TopologyCoverageDecision {
  scopeIds: string[];
  enroll: boolean;
  managementMode: 'inherit-root' | 'keep';
}

export interface TopologyCoverageRequestInput {
  child: TopologyCoverageChild;
  root: TopologyCoverageRoot;
  trigger: TopologyCoverageTrigger;
  dryRun: boolean;
}

export type TopologyCoverageProviderOutcome =
  /** No authorized provider: leave the child's derived links untouched. */
  | { kind: 'not-authorized' }
  /** The grant exists but is disabled: withdraw. */
  | { kind: 'withdrawn'; pluginId: string }
  | { kind: 'decided'; pluginId: string; decision: TopologyCoverageDecision }
  /** The provider failed, timed out or asked for something it may not have: deny. */
  | { kind: 'denied'; pluginId: string; reason: string };

export interface TopologyCoveragePolicyView {
  enabled: boolean;
  authorized: boolean;
  pluginId?: string | undefined;
  updatedAt?: Date | undefined;
}

/** Implemented by the account runtime, where plugins are loaded. */
export interface TopologyCoverageProvider {
  decide(input: TopologyCoverageRequestInput): Promise<TopologyCoverageProviderOutcome>;
  readPolicy(root: Pick<TopologyCoverageRoot, 'id' | 'chatId' | 'displayName'>): Promise<TopologyCoveragePolicyView>;
  changePolicy(input: {
    root: Pick<TopologyCoverageRoot, 'id' | 'chatId' | 'displayName'>;
    enabled: boolean;
    actorIdentityId?: string | undefined;
  }): Promise<TopologyCoveragePolicyView>;
}

/**
 * The legacy rule, kept as a pure function so shadow mode can compare it with a
 * plugin's answer: an enabled policy covers every non-ignored child with the
 * root's explicit community scopes, enrolls it and copies the root's mode.
 * `undefined` means the legacy writer leaves the child alone (no policy row).
 */
export function legacyTopologyCoverageDecision(input: {
  child: Pick<TopologyCoverageChild, 'enrollmentStatus'>;
  root: TopologyCoverageRoot;
  policy: { enabled: boolean } | null | undefined;
}): TopologyCoverageDecision | undefined {
  if (!input.policy || isCoverageFrozen(input.child.enrollmentStatus)) {
    return undefined;
  }
  const communityScopes = input.policy.enabled
    ? input.root.attachedScopes.filter((scope) => scope.kind === 'COMMUNITY_LIKE').map((scope) => scope.id)
    : [];
  if (isCoverageBlocked(input.child.enrollmentStatus) || communityScopes.length === 0) {
    return { scopeIds: [], enroll: false, managementMode: 'keep' };
  }
  return { scopeIds: communityScopes, enroll: true, managementMode: 'inherit-root' };
}

export function isCoverageBlocked(status: EnrollmentStatus): boolean {
  return status === EnrollmentStatus.IGNORED || status === EnrollmentStatus.LEFT;
}

/**
 * A group the bot has left keeps the coverage it had: its archive still
 * belongs to the same collections. No writer adds or removes its links.
 */
export function isCoverageFrozen(status: EnrollmentStatus): boolean {
  return status === EnrollmentStatus.LEFT;
}

/**
 * Host enforcement of a plugin decision. Every requested scope must be one of
 * the root's explicit scopes; blocked groups get nothing.
 */
export function validateTopologyCoverageDecision(
  raw: unknown,
  input: { child: Pick<TopologyCoverageChild, 'enrollmentStatus'>; root: TopologyCoverageRoot }
): { ok: true; decision: TopologyCoverageDecision } | { ok: false; reason: string } {
  if (raw === undefined || raw === null) {
    return { ok: true, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } };
  }
  if (typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, reason: 'decision must be an object' };
  }
  const record = raw as Record<string, unknown>;
  const scopeIds = record.attachScopeIds;
  if (!Array.isArray(scopeIds) || scopeIds.some((value) => typeof value !== 'string' || !value.trim())) {
    return { ok: false, reason: 'attachScopeIds must be a list of scope IDs' };
  }
  const unique = [...new Set(scopeIds.map((value) => (value as string).trim()))];
  if (unique.length > TOPOLOGY_COVERAGE_MAX_SCOPES) {
    return { ok: false, reason: `at most ${TOPOLOGY_COVERAGE_MAX_SCOPES} scopes may be derived` };
  }
  const allowed = new Set(input.root.attachedScopes.map((scope) => scope.id));
  const foreign = unique.filter((scopeId) => !allowed.has(scopeId));
  if (foreign.length > 0) {
    return { ok: false, reason: `scopes are not explicit scopes of the root: ${foreign.join(', ')}` };
  }
  if (record.enroll !== undefined && typeof record.enroll !== 'boolean') {
    return { ok: false, reason: 'enroll must be a boolean' };
  }
  const mode = record.managementMode ?? 'keep';
  if (mode !== 'inherit-root' && mode !== 'keep') {
    return { ok: false, reason: 'managementMode must be inherit-root or keep' };
  }
  if (isCoverageBlocked(input.child.enrollmentStatus) || unique.length === 0) {
    return { ok: true, decision: { scopeIds: [], enroll: false, managementMode: 'keep' } };
  }
  return {
    ok: true,
    decision: {
      scopeIds: unique.sort(),
      enroll: record.enroll === true,
      managementMode: mode
    }
  };
}

export function sameTopologyCoverageDecision(
  left: TopologyCoverageDecision | undefined,
  right: TopologyCoverageDecision | undefined
): boolean {
  if (!left || !right) {
    return left === right;
  }
  const leftScopes = [...left.scopeIds].sort();
  const rightScopes = [...right.scopeIds].sort();
  if (leftScopes.length !== rightScopes.length || leftScopes.some((scopeId, index) => scopeId !== rightScopes[index])) {
    return false;
  }
  if (leftScopes.length === 0) {
    return true;
  }
  return left.enroll === right.enroll && left.managementMode === right.managementMode;
}

export function providerOutcomeAsDecision(outcome: TopologyCoverageProviderOutcome): TopologyCoverageDecision | undefined {
  switch (outcome.kind) {
    case 'not-authorized':
      return undefined;
    case 'withdrawn':
    case 'denied':
      return { scopeIds: [], enroll: false, managementMode: 'keep' };
    case 'decided':
      return outcome.decision;
  }
}

/**
 * Ownership is read once per process. Switching owners is recorded with a
 * runtime revision and takes effect when the bot and worker restart, so two
 * writers never run in one process.
 */
export class TopologyCoverageOwnershipReader {
  private cached: Promise<{ owner: TopologyCoverageOwner; pluginId?: string | undefined }> | undefined;

  constructor(
    private readonly db: PrismaClient,
    private readonly runtimeBindingId: string
  ) {}

  read(): Promise<{ owner: TopologyCoverageOwner; pluginId?: string | undefined }> {
    this.cached ??= this.load().catch((error) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }

  private async load(): Promise<{ owner: TopologyCoverageOwner; pluginId?: string | undefined }> {
    const delegate = (this.db as PrismaClient & {
      topologyCoverageOwnership?: PrismaClient['topologyCoverageOwnership'] | undefined;
    }).topologyCoverageOwnership;
    if (!delegate) {
      return { owner: 'legacy' };
    }
    const row = await delegate.findUnique({ where: { runtimeBindingId: this.runtimeBindingId } });
    const owner = TOPOLOGY_COVERAGE_OWNERS.find((candidate) => candidate === row?.owner) ?? 'legacy';
    return { owner, ...(row?.pluginId ? { pluginId: row.pluginId } : {}) };
  }
}
