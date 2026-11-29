import type { PrismaClient } from '@prisma/client';

export const HOST_DECISION_OWNERS = ['legacy', 'shadow', 'plugin'] as const;
export type HostDecisionOwner = (typeof HOST_DECISION_OWNERS)[number];

/** Access decisions whose writer can move from host rules to a plugin, one at a time. */
export const HOST_DECISIONS = ['chat-archive.read', 'private-commands'] as const;
export type HostDecision = (typeof HOST_DECISIONS)[number];

export interface HostDecisionOwnershipState {
  owner: HostDecisionOwner;
  pluginId?: string | undefined;
}

/**
 * Who writes one decision for one binding. Read once per process, so an ownership switch takes
 * effect when the bot and worker restart. A database without the table reads as legacy.
 */
export class HostDecisionOwnershipReader {
  private cached: Promise<HostDecisionOwnershipState> | undefined;

  constructor(
    private readonly db: PrismaClient,
    private readonly runtimeBindingId: string,
    private readonly decision: HostDecision
  ) {}

  read(): Promise<HostDecisionOwnershipState> {
    this.cached ??= this.load().catch((error) => {
      this.cached = undefined;
      throw error;
    });
    return this.cached;
  }

  private async load(): Promise<HostDecisionOwnershipState> {
    const delegate = (this.db as PrismaClient & {
      hostDecisionOwnership?: PrismaClient['hostDecisionOwnership'] | undefined;
    }).hostDecisionOwnership;
    if (!delegate) return { owner: 'legacy' };
    const row = await delegate.findUnique({
      where: { runtimeBindingId_decision: { runtimeBindingId: this.runtimeBindingId, decision: this.decision } }
    });
    const owner = HOST_DECISION_OWNERS.find((candidate) => candidate === row?.owner) ?? 'legacy';
    return { owner, ...(row?.pluginId ? { pluginId: row.pluginId } : {}) };
  }
}
