import { type PrismaClient, WhatsAppSessionRole } from '@prisma/client';
import type {
  NormalizedMessage,
  ObjectStateUpdate,
  PollVoteEvent,
  TransportMessageObservation
} from '../transport/transportTypes';
import { canonicalWhatsAppMessageId } from '../transport/messageIds';
import type { IdentityAddressService, StableIdentityAddressResolution } from '../identity/identityAddressService';

export type AccountRouteDisposition = 'process' | 'archive-only' | 'ignore';

export interface AccountRouteDecision {
  disposition: AccountRouteDisposition;
  accountId?: string | undefined;
  reason?: string | undefined;
}

export type AccountMessageClassificationDisposition = 'process-candidate' | 'archive-only' | 'ignore';

export interface AccountMessageClassification {
  disposition: AccountMessageClassificationDisposition;
  accountId?: string | undefined;
  reason?: string | undefined;
}

export interface AccountProcessingClaimDecision {
  claimed: boolean;
  accountId: string;
  reason?: string | undefined;
}

interface RuntimeSessionContext {
  sessionId: string;
  bindingId?: string | undefined;
  bindingAccountId?: string | null | undefined;
  bindingSessionId?: string | null | undefined;
  sessionFound: boolean;
  accountId?: string | null | undefined;
  role?: WhatsAppSessionRole | undefined;
  sessionWid?: string | null | undefined;
  accountWid?: string | null | undefined;
  sessionIdentityId?: string | null | undefined;
  accountIdentityId?: string | null | undefined;
  widOwnerAccountId?: string | null | undefined;
  identityConflictReason?: string | undefined;
}

interface RoutableSession {
  accountId: string;
  role: WhatsAppSessionRole;
}

type AccountIgnoreDecision = AccountRouteDecision & { disposition: 'ignore' };

const DEFAULT_SESSION_CONTEXT_CACHE_TTL_MS = 5_000;

export interface WhatsAppAccountRoutingOptions {
  sessionContextCacheTtlMs?: number | undefined;
  now?: (() => number) | undefined;
}

export class WhatsAppAccountRoutingService {
  private sessionContextCache: { value: RuntimeSessionContext; expiresAtMs: number } | undefined;
  private sessionContextLoad: Promise<RuntimeSessionContext> | undefined;

  constructor(
    private readonly db: PrismaClient,
    private readonly whatsAppAccountId: string,
    private readonly runtimeBindingId: string,
    private readonly whatsAppSessionId: string,
    private readonly identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentity'>,
    private readonly options: WhatsAppAccountRoutingOptions = {}
  ) {}

  async classifyMessage(observation: TransportMessageObservation): Promise<AccountMessageClassification> {
    const route = await this.routableSession();
    if ('disposition' in route) {
      return route;
    }
    if (route.role === WhatsAppSessionRole.ARCHIVE_ONLY) {
      return {
        disposition: 'archive-only',
        accountId: route.accountId,
        reason: 'archive_only'
      };
    }
    if (observation.kind !== 'content') {
      return {
        disposition: 'archive-only',
        accountId: route.accountId,
        reason: `${observation.kind}-event`
      };
    }

    return {
      disposition: 'process-candidate',
      accountId: route.accountId
    };
  }

  async claimMessageProcessing(message: NormalizedMessage, accountId: string): Promise<AccountProcessingClaimDecision> {
    return this.claimProcessing({
      accountId,
      waMsgId: message.id,
      chatId: message.chatId
    });
  }

  async releaseMessageProcessing(message: NormalizedMessage, accountId: string): Promise<boolean> {
    const waMsgId = canonicalWhatsAppMessageId(message.id);
    const released = await this.db.whatsAppAccountProcessingReceipt.deleteMany({
      where: {
        whatsAppAccountId: accountId,
        waMsgId,
        firstRuntimeBindingId: this.runtimeBindingId
      }
    });
    return released.count === 1;
  }

  async routePollVote(vote: PollVoteEvent): Promise<AccountRouteDecision> {
    const route = await this.routableSession();
    if ('disposition' in route) {
      return route;
    }
    if (!vote.pollChatId) {
      return {
        disposition: 'ignore',
        accountId: route.accountId,
        reason: 'missing-poll-chat-id'
      };
    }
    if (route.role !== WhatsAppSessionRole.ACTIVE_ROUTED) {
      return {
        disposition: 'archive-only',
        accountId: route.accountId,
        reason: route.role.toLowerCase()
      };
    }
    const claim = await this.claimProcessing({
      accountId: route.accountId,
      waMsgId: pollVoteProcessingKey(vote),
      chatId: vote.pollChatId
    });
    return claim.claimed
      ? { disposition: 'process', accountId: claim.accountId }
      : {
          disposition: 'archive-only',
          accountId: claim.accountId,
          reason: claim.reason
        };
  }

  async routeObjectStateUpdate(update: ObjectStateUpdate): Promise<AccountRouteDecision> {
    const route = await this.routableSession();
    if ('disposition' in route) {
      return route;
    }
    if (!update.chatId.trim()) {
      return {
        disposition: 'ignore',
        accountId: route.accountId,
        reason: 'missing-object-state-chat-id'
      };
    }
    return route.role === WhatsAppSessionRole.ACTIVE_ROUTED
      ? { disposition: 'process', accountId: route.accountId }
      : {
          disposition: 'archive-only',
          accountId: route.accountId,
          reason: route.role.toLowerCase()
        };
  }

  private async routableSession(): Promise<RoutableSession | AccountIgnoreDecision> {
    const session = await this.cachedRuntimeSessionContext();
    if (!session.bindingId) {
      return { disposition: 'ignore', reason: 'missing-runtime-binding' };
    }
    if (!session.sessionFound) {
      return { disposition: 'ignore', reason: 'missing-whatsapp-session' };
    }
    if (session.bindingSessionId !== this.whatsAppSessionId) {
      return {
        disposition: 'ignore',
        accountId: session.accountId ?? undefined,
        reason: 'runtime-binding-session-mismatch'
      };
    }
    if (
      !session.accountId ||
      session.accountId !== this.whatsAppAccountId ||
      session.bindingAccountId !== this.whatsAppAccountId
    ) {
      return {
        disposition: 'ignore',
        accountId: session.accountId ?? undefined,
        reason: 'different-account'
      };
    }
    if (session.role === WhatsAppSessionRole.DISABLED) {
      return {
        disposition: 'ignore',
        accountId: session.accountId,
        reason: 'disabled'
      };
    }
    if (!session.role) {
      return {
        disposition: 'ignore',
        accountId: session.accountId,
        reason: 'missing-session-role'
      };
    }
    const widConflictReason = sessionWidConflictReason(session);
    if (widConflictReason) {
      return {
        disposition: 'ignore',
        accountId: session.accountId,
        reason: widConflictReason
      };
    }
    return {
      accountId: session.accountId,
      role: session.role
    };
  }

  private async claimProcessing(input: {
    accountId: string;
    waMsgId: string;
    chatId: string;
  }): Promise<AccountProcessingClaimDecision> {
    const waMsgId = canonicalWhatsAppMessageId(input.waMsgId);
    const claimed = await this.db.whatsAppAccountProcessingReceipt.createMany({
      data: [{
        whatsAppAccountId: input.accountId,
        waMsgId,
        chatId: input.chatId,
        firstRuntimeBindingId: this.runtimeBindingId || null
      }],
      skipDuplicates: true
    });
    if (claimed.count === 1) {
      return {
        claimed: true,
        accountId: input.accountId
      };
    }
    return {
      claimed: false,
      accountId: input.accountId,
      reason: 'duplicate-account-message'
    };
  }

  clearRuntimeSessionCache(): void {
    this.sessionContextCache = undefined;
    this.sessionContextLoad = undefined;
  }

  async reloadRuntimeSessionContext(): Promise<RuntimeSessionContext> {
    this.clearRuntimeSessionCache();
    return this.cachedRuntimeSessionContext();
  }

  private async cachedRuntimeSessionContext(): Promise<RuntimeSessionContext> {
    const ttlMs = this.sessionContextCacheTtlMs();
    if (ttlMs <= 0) {
      return this.loadRuntimeSessionContext();
    }
    const now = this.now();
    if (this.sessionContextCache && this.sessionContextCache.expiresAtMs > now) {
      return this.sessionContextCache.value;
    }
    if (this.sessionContextLoad) {
      return this.sessionContextLoad;
    }
    const load = this.loadRuntimeSessionContext()
      .then((context) => {
        this.sessionContextCache = {
          value: context,
          expiresAtMs: this.now() + ttlMs
        };
        return context;
      })
      .finally(() => {
        if (this.sessionContextLoad === load) {
          this.sessionContextLoad = undefined;
        }
      });
    this.sessionContextLoad = load;
    return load;
  }

  private async loadRuntimeSessionContext(): Promise<RuntimeSessionContext> {
    const [binding, session] = await Promise.all([
      this.runtimeBindingId
        ? this.db.runtimeBinding.findUnique({
            where: { id: this.runtimeBindingId },
            select: {
              id: true,
              whatsAppAccountId: true,
              whatsAppSessionId: true
            }
          })
        : Promise.resolve(null),
      this.whatsAppSessionId
        ? this.db.whatsAppSession.findUnique({
            where: { id: this.whatsAppSessionId },
            select: {
              id: true,
              whatsAppAccountId: true,
              role: true,
              wid: true,
              account: {
                select: { wid: true }
              }
            }
          })
        : Promise.resolve(null)
    ]);
    const sessionWid = session?.wid?.trim() || null;
    const accountWid = session?.account?.wid?.trim() || null;
    const identities = await this.resolveRuntimeAccountIdentities({
      sessionWid,
      accountWid,
      accountId: session?.whatsAppAccountId ?? null
    });
    return {
      sessionId: this.whatsAppSessionId,
      bindingId: binding?.id,
      bindingAccountId: binding?.whatsAppAccountId,
      bindingSessionId: binding?.whatsAppSessionId,
      sessionFound: Boolean(session),
      accountId: session?.whatsAppAccountId,
      role: session?.role,
      sessionWid,
      accountWid,
      ...identities
    };
  }

  private async resolveRuntimeAccountIdentities(input: {
    sessionWid: string | null;
    accountWid: string | null;
    accountId: string | null;
  }): Promise<Pick<RuntimeSessionContext,
    'sessionIdentityId' | 'accountIdentityId' | 'widOwnerAccountId' | 'identityConflictReason'
  >> {
    if (!input.sessionWid) {
      return {};
    }
    let sessionIdentity: StableIdentityAddressResolution;
    try {
      sessionIdentity = await this.identityAddresses.resolveStableIdentity(input.sessionWid);
    } catch {
      return { identityConflictReason: 'session-identity-unavailable' };
    }
    let accountIdentityId: string | null = null;
    if (input.accountWid) {
      try {
        accountIdentityId = (await this.identityAddresses.resolveStableIdentity(input.accountWid)).identityId;
      } catch {
        return {
          sessionIdentityId: sessionIdentity.identityId,
          identityConflictReason: 'account-identity-unavailable'
        };
      }
    }
    let accounts: Array<{ id: string; wid: string | null }>;
    try {
      accounts = await this.db.whatsAppAccount.findMany({
        where: { wid: { not: null } },
        select: { id: true, wid: true }
      });
    } catch {
      return {
        sessionIdentityId: sessionIdentity.identityId,
        accountIdentityId,
        identityConflictReason: 'account-identity-ownership-unavailable'
      };
    }
    const owners: Array<{ id: string }> = [];
    for (const account of accounts) {
      if (!account.wid) {
        continue;
      }
      try {
        const ownerIdentity = await this.identityAddresses.resolveStableIdentity(account.wid);
        if (ownerIdentity.identityId === sessionIdentity.identityId) {
          owners.push({ id: account.id });
        }
      } catch {
        return {
          sessionIdentityId: sessionIdentity.identityId,
          accountIdentityId,
          identityConflictReason: 'account-identity-ownership-unavailable'
        };
      }
    }
    const conflictingOwner = owners.find((owner) => owner.id !== input.accountId);
    return {
      sessionIdentityId: sessionIdentity.identityId,
      accountIdentityId,
      widOwnerAccountId: conflictingOwner?.id ?? owners[0]?.id ?? null
    };
  }

  private sessionContextCacheTtlMs(): number {
    return this.options.sessionContextCacheTtlMs ?? DEFAULT_SESSION_CONTEXT_CACHE_TTL_MS;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function sessionWidConflictReason(session: RuntimeSessionContext): string | undefined {
  if (session.identityConflictReason) {
    return session.identityConflictReason;
  }
  if (!session.sessionWid) {
    return undefined;
  }
  if (!session.sessionIdentityId) {
    return 'session-identity-unavailable';
  }
  if (session.accountWid && !session.accountIdentityId) {
    return 'account-identity-unavailable';
  }
  if (session.accountIdentityId && session.accountIdentityId !== session.sessionIdentityId) {
    return 'session-wid-mismatch';
  }
  if (session.widOwnerAccountId && session.accountId && session.widOwnerAccountId !== session.accountId) {
    return 'session-wid-owned-by-different-account';
  }
  return undefined;
}

function pollVoteProcessingKey(vote: PollVoteEvent): string {
  return vote.sourceWaMsgId;
}
