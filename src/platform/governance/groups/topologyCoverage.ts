import { EnrollmentStatus, ManagementMode, type PrismaClient } from '@prisma/client';

/**
 * Derived scope coverage: a group WhatsApp links below a root may be covered by
 * the root's explicit scopes. WABP observes the link and enforces the limits;
 * the plugin an operator authorized for the root decides.
 */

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
  attachedScopes: Array<{ id: string; name: string; kind: string; memberCollection: boolean }>;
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
 * Which loaded plugin provides coverage. A binding may record an explicit choice
 * (TopologyCoverageOwnership.pluginId, set when several plugins subscribe to
 * `group.topology`); otherwise the only provider is used. Read once per process.
 */
export class TopologyCoverageProviderChoice {
  private cached: Promise<string | undefined> | undefined;

  constructor(
    private readonly db: PrismaClient,
    private readonly runtimeBindingId: string
  ) {}

  /** The recorded plugin, or the single candidate; undefined when none or ambiguous. */
  async pluginId(candidates: readonly string[]): Promise<string | undefined> {
    const recorded = await this.recorded();
    if (recorded) {
      return candidates.includes(recorded) ? recorded : undefined;
    }
    return candidates.length === 1 ? candidates[0] : undefined;
  }

  private recorded(): Promise<string | undefined> {
    this.cached ??= this.load().catch((error) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }

  private async load(): Promise<string | undefined> {
    const delegate = (this.db as PrismaClient & {
      topologyCoverageOwnership?: PrismaClient['topologyCoverageOwnership'] | undefined;
    }).topologyCoverageOwnership;
    if (!delegate) {
      return undefined;
    }
    const row = await delegate.findUnique({ where: { runtimeBindingId: this.runtimeBindingId } });
    return row?.pluginId ?? undefined;
  }
}
