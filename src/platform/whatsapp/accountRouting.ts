import { Prisma, type PrismaClient, WhatsAppAccountRouteKind, WhatsAppSessionRole } from '@prisma/client';
import { prisma } from '../db/prisma';
import type { NormalizedMessage, PollVoteUpdate } from '../transport/transportTypes';
import { resolveBotProfileId, resolveRuntimeBindingId, resolveWhatsAppSessionId } from '../tenancy/botProfileTenant';
import { RuntimeLeaseService } from './runtimeLease';

export interface AccountRouteDecision {
  handle: boolean;
  accountId?: string | undefined;
  routedBotProfileId?: string | undefined;
  reason?: string | undefined;
}

interface RuntimeSessionContext {
  sessionId: string;
  accountId?: string | null | undefined;
  role?: WhatsAppSessionRole | undefined;
}

export class WhatsAppAccountRoutingService {
  private readonly leases: RuntimeLeaseService;

  constructor(
    private readonly db: PrismaClient = prisma,
    private readonly botProfileId: string = resolveBotProfileId(),
    private readonly runtimeBindingId: string = resolveRuntimeBindingId(undefined, botProfileId),
    private readonly whatsAppSessionId: string = resolveWhatsAppSessionId(undefined, botProfileId)
  ) {
    this.leases = new RuntimeLeaseService(db, runtimeBindingId);
  }

  async shouldArchiveMessage(message: NormalizedMessage): Promise<boolean> {
    const session = await this.runtimeSessionContext();
    if (!session.accountId) {
      return true;
    }
    try {
      await this.db.whatsAppAccountArchiveReceipt.create({
        data: {
          whatsAppAccountId: session.accountId,
          waMsgId: message.id,
          chatId: message.chatId,
          firstRuntimeBindingId: this.runtimeBindingId || null
        }
      });
      return true;
    } catch (error) {
      if (isUniqueConstraint(error)) {
        return false;
      }
      throw error;
    }
  }

  async shouldProcessMessage(message: NormalizedMessage): Promise<AccountRouteDecision> {
    const session = await this.runtimeSessionContext();
    if (!session.accountId) {
      return { handle: true, reason: 'legacy-session' };
    }
    if (session.role === WhatsAppSessionRole.DISABLED || session.role === WhatsAppSessionRole.ARCHIVE_ONLY) {
      return { handle: false, accountId: session.accountId, reason: session.role.toLowerCase() };
    }

    const routedBotProfileId = await this.routedBotProfileFor({
      accountId: session.accountId,
      chatId: message.chatId,
      body: message.body
    });
    if (routedBotProfileId !== this.botProfileId) {
      return {
        handle: false,
        accountId: session.accountId,
        routedBotProfileId,
        reason: 'routed-to-another-profile'
      };
    }
    if (!(await this.leases.acquire({ whatsAppAccountId: session.accountId, workflowKey: `message:${routedBotProfileId}` }))) {
      return {
        handle: false,
        accountId: session.accountId,
        routedBotProfileId,
        reason: 'workflow-lease-held'
      };
    }

    return this.claimProcessing({
      accountId: session.accountId,
      waMsgId: message.id,
      chatId: message.chatId,
      routedBotProfileId
    });
  }

  async shouldProcessPollVote(vote: PollVoteUpdate): Promise<AccountRouteDecision> {
    const session = await this.runtimeSessionContext();
    if (!session.accountId || !vote.pollChatId) {
      return { handle: true, reason: 'legacy-session' };
    }
    if (session.role === WhatsAppSessionRole.DISABLED || session.role === WhatsAppSessionRole.ARCHIVE_ONLY) {
      return { handle: false, accountId: session.accountId, reason: session.role.toLowerCase() };
    }
    const routedBotProfileId = await this.routedBotProfileFor({
      accountId: session.accountId,
      chatId: vote.pollChatId,
      body: ''
    });
    if (routedBotProfileId !== this.botProfileId) {
      return {
        handle: false,
        accountId: session.accountId,
        routedBotProfileId,
        reason: 'routed-to-another-profile'
      };
    }
    if (!(await this.leases.acquire({ whatsAppAccountId: session.accountId, workflowKey: `poll:${routedBotProfileId}` }))) {
      return {
        handle: false,
        accountId: session.accountId,
        routedBotProfileId,
        reason: 'workflow-lease-held'
      };
    }
    return this.claimProcessing({
      accountId: session.accountId,
      waMsgId: `poll:${vote.pollWaMsgId}:${vote.voterWid}:${vote.interactedAt?.toISOString() ?? ''}`,
      chatId: vote.pollChatId,
      routedBotProfileId
    });
  }

  private async claimProcessing(input: {
    accountId: string;
    waMsgId: string;
    chatId: string;
    routedBotProfileId: string;
  }): Promise<AccountRouteDecision> {
    try {
      await this.db.whatsAppAccountProcessingReceipt.create({
        data: {
          whatsAppAccountId: input.accountId,
          waMsgId: input.waMsgId,
          chatId: input.chatId,
          routedBotProfileId: input.routedBotProfileId,
          firstRuntimeBindingId: this.runtimeBindingId || null
        }
      });
      return {
        handle: true,
        accountId: input.accountId,
        routedBotProfileId: input.routedBotProfileId
      };
    } catch (error) {
      if (isUniqueConstraint(error)) {
        return {
          handle: false,
          accountId: input.accountId,
          routedBotProfileId: input.routedBotProfileId,
          reason: 'duplicate-account-message'
        };
      }
      throw error;
    }
  }

  private async routedBotProfileFor(input: {
    accountId: string;
    chatId: string;
    body: string;
  }): Promise<string> {
    const routes = await this.db.whatsAppAccountRoute.findMany({
      where: {
        whatsAppAccountId: input.accountId,
        enabled: true
      },
      orderBy: [
        { priority: 'asc' },
        { createdAt: 'asc' },
        { id: 'asc' }
      ],
      select: {
        kind: true,
        matchValue: true,
        botProfileId: true
      }
    });
    const body = input.body.trim().toLowerCase();
    for (const route of routes) {
      const matchValue = route.matchValue.trim();
      if (route.kind === WhatsAppAccountRouteKind.CHAT && matchValue === input.chatId) {
        return route.botProfileId;
      }
      if (route.kind === WhatsAppAccountRouteKind.COMMAND_PREFIX && matchValue && body.startsWith(matchValue.toLowerCase())) {
        return route.botProfileId;
      }
      if (route.kind === WhatsAppAccountRouteKind.DEFAULT && !matchValue) {
        return route.botProfileId;
      }
    }
    return this.fallbackBotProfileForAccount(input.accountId);
  }

  private async fallbackBotProfileForAccount(accountId: string): Promise<string> {
    const binding = await this.db.runtimeBinding.findFirst({
      where: {
        whatsAppSession: {
          whatsAppAccountId: accountId
        }
      },
      orderBy: [
        { createdAt: 'asc' },
        { id: 'asc' }
      ],
      select: { botProfileId: true }
    });
    return binding?.botProfileId ?? this.botProfileId;
  }

  private async runtimeSessionContext(): Promise<RuntimeSessionContext> {
    if (!this.whatsAppSessionId) {
      return { sessionId: '', role: WhatsAppSessionRole.ACTIVE_ROUTED };
    }
    const session = await this.db.whatsAppSession.findUnique({
      where: { id: this.whatsAppSessionId },
      select: {
        id: true,
        whatsAppAccountId: true,
        role: true
      }
    });
    return {
      sessionId: this.whatsAppSessionId,
      accountId: session?.whatsAppAccountId,
      role: session?.role ?? WhatsAppSessionRole.ACTIVE_ROUTED
    };
  }
}

function isUniqueConstraint(error: unknown): boolean {
  return error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2002';
}
