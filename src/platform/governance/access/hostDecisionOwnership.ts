import type { PrismaClient } from '@prisma/client';

/** Access decisions that plugins take and the host enforces. */
export const HOST_DECISIONS = ['chat-archive.read', 'private-commands'] as const;
export type HostDecision = (typeof HOST_DECISIONS)[number];

export interface HostDecisionOwnershipState {
  /** The one plugin whose records count, when the binding recorded a choice. */
  pluginId?: string | undefined;
}

/**
 * Which plugin's records a binding uses for one decision. Without a recorded choice every plugin's
 * records for the capability count, which is never wider than any one of them. Read once per process.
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
    if (!delegate) return {};
    const row = await delegate.findUnique({
      where: { runtimeBindingId_decision: { runtimeBindingId: this.runtimeBindingId, decision: this.decision } }
    });
    return row?.pluginId ? { pluginId: row.pluginId } : {};
  }
}
