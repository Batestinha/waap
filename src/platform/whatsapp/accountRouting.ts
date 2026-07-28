import { Prisma, type PrismaClient, WhatsAppSessionRole } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage, PollVoteUpdate } from '../transport/transportTypes';
import { resolveWhatsAppAccountId, resolveRuntimeBindingId, resolveWhatsAppSessionId } from '../tenancy/accountTenant';
import { normalizedPlatformWid } from './accountService';

export interface AccountRouteDecision {
  handle: boolean;
  accountId?: string | undefined;
  reason?: string | undefined;
}

interface RuntimeSessionContext {
  sessionId: string;
  accountId?: string | null | undefined;
  role?: WhatsAppSessionRole | undefined;
  sessionWid?: string | null | undefined;
  accountWid?: string | null | undefined;
  widOwnerAccountId?: string | null | undefined;
}

const DEFAULT_SESSION_CONTEXT_CACHE_TTL_MS = 5_000;

export interface WhatsAppAccountRoutingOptions {
  sessionContextCacheTtlMs?: number | undefined;
  now?: (() => number) | undefined;
}

export class WhatsAppAccountRoutingService {
  private sessionContextCache: { value: RuntimeSessionContext; expiresAtMs: number } | undefined;
  private sessionContextLoad: Promise<RuntimeSessionContext> | undefined;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly whatsAppAccountId: string = resolveWhatsAppAccountId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, whatsAppAccountId),
    private readonly whatsAppSessionId: string = resolveWhatsAppSessionId(undefined, whatsAppAccountId),
    private readonly options: WhatsAppAccountRoutingOptions = {}
  ) {}

  async shouldProcessMessage(message: NormalizedMessage): Promise<AccountRouteDecision> {
    const session = await this.cachedRuntimeSessionContext();
    if (!session.accountId) {
      return { handle: true, reason: 'legacy-session' };
    }
    if (session.role === WhatsAppSessionRole.DISABLED || session.role === WhatsAppSessionRole.ARCHIVE_ONLY) {
      return { handle: false, accountId: session.accountId, reason: session.role.toLowerCase() };
    }
    const widConflictReason = sessionWidConflictReason(session);
    if (widConflictReason) {
      return { handle: false, accountId: session.accountId, reason: widConflictReason };
    }
    if (session.accountId !== this.whatsAppAccountId) {
      return {
        handle: false,
        accountId: session.accountId,
        reason: 'different-account'
      };
    }

    return this.claimProcessing({
      accountId: session.accountId,
      waMsgId: message.id,
      chatId: message.chatId
    });
  }

  async shouldProcessPollVote(vote: PollVoteUpdate): Promise<AccountRouteDecision> {
    const session = await this.cachedRuntimeSessionContext();
    if (!session.accountId || !vote.pollChatId) {
      return { handle: true, reason: 'legacy-session' };
    }
    if (session.role === WhatsAppSessionRole.DISABLED || session.role === WhatsAppSessionRole.ARCHIVE_ONLY) {
      return { handle: false, accountId: session.accountId, reason: session.role.toLowerCase() };
    }
    const widConflictReason = sessionWidConflictReason(session);
    if (widConflictReason) {
      return { handle: false, accountId: session.accountId, reason: widConflictReason };
    }
    if (session.accountId !== this.whatsAppAccountId) {
      return {
        handle: false,
        accountId: session.accountId,
        reason: 'different-account'
      };
    }
    return this.claimProcessing({
      accountId: session.accountId,
      waMsgId: `poll:${vote.pollWaMsgId}:${vote.voterWid}:${vote.interactedAt?.toISOString() ?? ''}`,
      chatId: vote.pollChatId
    });
  }

  private async claimProcessing(input: {
    accountId: string;
    waMsgId: string;
    chatId: string;
  }): Promise<AccountRouteDecision> {
    try {
      await this.db.whatsAppAccountProcessingReceipt.create({
        data: {
          whatsAppAccountId: input.accountId,
          waMsgId: input.waMsgId,
          chatId: input.chatId,
          firstRuntimeBindingId: this.runtimeBindingId || null
        }
      });
      return {
        handle: true,
        accountId: input.accountId
      };
    } catch (error) {
      if (isUniqueConstraint(error)) {
        return {
          handle: false,
          accountId: input.accountId,
          reason: 'duplicate-account-message'
        };
      }
      throw error;
    }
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
    if (!this.whatsAppSessionId) {
      return { sessionId: '', role: WhatsAppSessionRole.ACTIVE_ROUTED };
    }
    const session = await this.db.whatsAppSession.findUnique({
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
    });
    const sessionWid = session?.wid?.trim() || null;
    const normalizedSessionWid = normalizedPlatformWid(sessionWid) ?? sessionWid;
    const widOwner = normalizedSessionWid && this.db.whatsAppAccount?.findFirst
      ? await this.db.whatsAppAccount.findFirst({
          where: {
            OR: uniqueStrings([sessionWid, normalizedSessionWid]).map((wid) => ({ wid }))
          },
          select: { id: true }
        })
      : null;
    return {
      sessionId: this.whatsAppSessionId,
      accountId: session?.whatsAppAccountId,
      role: session?.role ?? WhatsAppSessionRole.ACTIVE_ROUTED,
      sessionWid,
      accountWid: session?.account?.wid ?? null,
      widOwnerAccountId: widOwner?.id ?? null
    };
  }

  private sessionContextCacheTtlMs(): number {
    return this.options.sessionContextCacheTtlMs ?? DEFAULT_SESSION_CONTEXT_CACHE_TTL_MS;
  }

  private now(): number {
    return this.options.now?.() ?? Date.now();
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}

function sessionWidConflictReason(session: RuntimeSessionContext): string | undefined {
  const sessionWid = normalizedPlatformWid(session.sessionWid) ?? session.sessionWid?.trim();
  if (!sessionWid) {
    return undefined;
  }
  const accountWid = normalizedPlatformWid(session.accountWid) ?? session.accountWid?.trim();
  if (accountWid && accountWid !== sessionWid) {
    return 'session-wid-mismatch';
  }
  if (session.widOwnerAccountId && session.accountId && session.widOwnerAccountId !== session.accountId) {
    return 'session-wid-owned-by-different-account';
  }
  return undefined;
}

function uniqueStrings(values: Array<string | null | undefined>): string[] {
  return [...new Set(values.map((value) => value?.trim()).filter((value): value is string => Boolean(value)))];
}
