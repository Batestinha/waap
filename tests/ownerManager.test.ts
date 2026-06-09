import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OtpPurpose, OwnerOtpSessionStatus, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../src/config';
import type { AuditLogger, AuditRecordInput } from '../src/audit/auditLog';
import { OwnerManager } from '../src/features/ownerManager/ownerManager';
import { MockTransportAdapter, type PollVoteUpdate } from '../src/wa/transportTypes';

const NOW = new Date('2026-06-09T12:00:00.000Z');

interface FakeIdentity {
  id: string;
  wid: string;
  displayName: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

interface FakeOwnerOtpSession {
  id: string;
  requesterIdentityId: string;
  status: OwnerOtpSessionStatus;
  purpose: OtpPurpose;
  otpHash: string | null;
  decisionPollWaMsgId: string | null;
  attempts: number;
  maxAttempts: number;
  expiresAt: Date;
  acceptedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  requester?: FakeIdentity;
}

interface FakeOwnerOnboardingBlock {
  id: string;
  identityId: string;
  blockedByIdentityId: string | null;
  sessionId: string | null;
  reason: string | null;
  active: boolean;
  createdAt: Date;
  updatedAt: Date;
  identity?: FakeIdentity;
}

interface FakeSubowner {
  identityId: string;
  status: 'ACTIVE' | 'REVOKED';
  createdAt: Date;
  identity: FakeIdentity;
}

interface FakeOwnerOtpDecisionPoll {
  id: string;
  sessionId: string;
  pollWaMsgId: string;
  recipientWid: string;
  createdAt: Date;
}

describe('OwnerManager owner onboarding gate', () => {
  beforeEach(() => {
    vi.useFakeTimers();
    vi.setSystemTime(NOW);
  });

  afterEach(() => {
    vi.useRealTimers();
  });

  it('returns an existing active session instead of creating a second owner poll request', async () => {
    const fixture = createOwnerManagerFixture();

    const first = await fixture.manager.requestNewOwnerSession('requester@c.us');
    const second = await fixture.manager.requestNewOwnerSession('requester@c.us');

    expect(first.status).toBe('created');
    expect(second).toMatchObject({
      status: 'duplicate',
      session: {
        sessionId: fixture.sessions[0]?.id,
        requesterWid: 'requester@c.us'
      }
    });
    expect(fixture.sessions).toHaveLength(1);
    expect(fixture.auditRecords.filter((row) => row.action === 'owner.new_owner_session.requested')).toHaveLength(1);
  });

  it('keeps a requester on cooldown after the active session expires', async () => {
    const fixture = createOwnerManagerFixture();
    await fixture.manager.requestNewOwnerSession('requester@c.us');

    vi.setSystemTime(new Date('2026-06-09T12:06:00.000Z'));
    const throttled = await fixture.manager.requestNewOwnerSession('requester@c.us');

    expect(throttled).toEqual({
      status: 'cooldown',
      retryAfter: new Date('2026-06-09T12:15:00.000Z')
    });
    expect(fixture.sessions).toHaveLength(1);
  });

  it('persists a requester block when the owner blocks a session', async () => {
    const fixture = createOwnerManagerFixture();
    const requested = await fixture.manager.requestNewOwnerSession('requester@c.us');
    if (requested.status !== 'created') {
      throw new Error('expected created session');
    }

    await expect(fixture.manager.blockNewOwnerSession('owner@c.us', requested.session.sessionId)).resolves.toBe('requester@c.us');
    const blocked = await fixture.manager.requestNewOwnerSession('requester@c.us');

    expect(blocked.status).toBe('blocked');
    expect(fixture.blocks).toMatchObject([
      {
        identityId: 'identity-1',
        blockedByIdentityId: 'identity-2',
        sessionId: requested.session.sessionId,
        active: true
      }
    ]);
    expect(fixture.auditRecords.some((row) => row.action === 'owner.new_owner_requester.blocked')).toBe(true);
  });

  it('lets the owner unblock a requester without bypassing the request cooldown', async () => {
    const fixture = createOwnerManagerFixture();
    const requested = await fixture.manager.requestNewOwnerSession('requester@c.us');
    if (requested.status !== 'created') {
      throw new Error('expected created session');
    }
    await fixture.manager.blockNewOwnerSession('owner@c.us', requested.session.sessionId);

    await expect(fixture.manager.unblockNewOwnerRequester('owner@c.us', 'requester@c.us')).resolves.toBe(true);
    const retried = await fixture.manager.requestNewOwnerSession('requester@c.us');

    expect(fixture.blocks[0]?.active).toBe(false);
    expect(retried.status).toBe('cooldown');
    expect(fixture.auditRecords.some((row) => row.action === 'owner.new_owner_requester.unblocked')).toBe(true);
  });

  it('sends decision polls to the bound owner and active subowners', async () => {
    const fixture = createOwnerManagerFixture();
    fixture.addSubowner('subowner@c.us');

    await expect(fixture.manager.listOwnerDecisionRecipientWids()).resolves.toEqual(['owner@c.us', 'subowner@c.us']);
  });

  it('locks the first valid owner decision poll vote and sends the OTP to the requester', async () => {
    const fixture = createOwnerManagerFixture();
    fixture.addSubowner('subowner@c.us');
    const requested = await fixture.manager.requestNewOwnerSession('requester@c.us');
    if (requested.status !== 'created') {
      throw new Error('expected created session');
    }
    await fixture.manager.attachDecisionPoll(requested.session.sessionId, 'owner@c.us', 'poll-owner');
    await fixture.manager.attachDecisionPoll(requested.session.sessionId, 'subowner@c.us', 'poll-subowner');

    const transport = new MockTransportAdapter();
    await expect(fixture.manager.handleDecisionPollVote(pollVote('poll-subowner', 'subowner@c.us', 'Approve', 1), transport)).resolves.toBe(true);

    expect(fixture.sessions[0]?.status).toBe(OwnerOtpSessionStatus.ACCEPTED);
    expect(transport.sentMessages).toHaveLength(3);
    expect(transport.sentMessages[0]).toMatchObject({
      chatId: 'owner@c.us',
      kind: 'text',
      payload: {
        text: 'Owner onboarding decision locked: approve for requester@c.us by subowner@c.us.'
      }
    });
    expect(transport.sentMessages[1]).toMatchObject({
      chatId: 'subowner@c.us',
      kind: 'text',
      payload: {
        text: 'Owner onboarding decision locked: approve for requester@c.us by subowner@c.us.'
      }
    });
    expect(transport.sentMessages[2]).toMatchObject({
      chatId: 'requester@c.us',
      kind: 'text'
    });
    expect((transport.sentMessages[2]?.payload as { text: string }).text).toMatch(/^OTP: \d{9}\nExpires at 2026-06-09T12:05:00.000Z\.$/);

    await fixture.manager.handleDecisionPollVote(pollVote('poll-owner', 'owner@c.us', 'Block', 3), transport);

    expect(transport.sentMessages).toHaveLength(3);
    expect(fixture.blocks).toHaveLength(0);
  });
});

function createOwnerManagerFixture() {
  const identities: FakeIdentity[] = [];
  const sessions: FakeOwnerOtpSession[] = [];
  const blocks: FakeOwnerOnboardingBlock[] = [];
  const subowners: FakeSubowner[] = [];
  const decisionPolls: FakeOwnerOtpDecisionPoll[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let identitySequence = 1;
  let sessionSequence = 1;
  let blockSequence = 1;
  let decisionPollSequence = 1;

  function ensureIdentity(wid: string, displayName?: string | null): FakeIdentity {
    const existing = identities.find((identity) => identity.wid === wid);
    if (existing) {
      existing.lastSeenAt = new Date();
      if (displayName) {
        existing.displayName = displayName;
      }
      return existing;
    }
    const identity = {
      id: `identity-${identitySequence}`,
      wid,
      displayName: displayName ?? null,
      firstSeenAt: new Date(),
      lastSeenAt: new Date()
    };
    identitySequence += 1;
    identities.push(identity);
    return identity;
  }

  function sessionWithRequester(session: FakeOwnerOtpSession): FakeOwnerOtpSession {
    const requester = identities.find((identity) => identity.id === session.requesterIdentityId);
    return {
      ...session,
      ...(requester ? { requester } : {})
    };
  }

  function addSubowner(wid: string): FakeSubowner {
    const identity = ensureIdentity(wid);
    const subowner = {
      identityId: identity.id,
      status: 'ACTIVE' as const,
      createdAt: new Date(),
      identity
    };
    subowners.push(subowner);
    return subowner;
  }

  function matchesSessionWhere(session: FakeOwnerOtpSession, where: any): boolean {
    if (where.id && session.id !== where.id) {
      return false;
    }
    if (where.requesterIdentityId && session.requesterIdentityId !== where.requesterIdentityId) {
      return false;
    }
    if (where.purpose && session.purpose !== where.purpose) {
      return false;
    }
    if (where.status?.in && !where.status.in.includes(session.status)) {
      return false;
    }
    if (typeof where.status === 'string' && session.status !== where.status) {
      return false;
    }
    if (where.expiresAt?.gt && !(session.expiresAt > where.expiresAt.gt)) {
      return false;
    }
    return true;
  }

  const db: any = {
    waIdentity: {
      upsert: async (args: any) => ensureIdentity(args.where.wid, args.create.displayName),
      findUnique: async (args: any) => {
        const identity = identities.find((row) => row.wid === args.where.wid || row.id === args.where.id);
        if (!identity) {
          return null;
        }
        if (args.include?.subowner) {
          return {
            ...identity,
            subowner: subowners.find((subowner) => subowner.identityId === identity.id) ?? null
          };
        }
        return identity;
      }
    },
    botInstance: {
      findUnique: async () => ({ id: 'test-bot', boundWid: 'owner@c.us' })
    },
    ownerOtpSession: {
      create: async (args: any) => {
        const session: FakeOwnerOtpSession = {
          id: `session-${sessionSequence}`,
          requesterIdentityId: args.data.requesterIdentityId,
          status: OwnerOtpSessionStatus.ACTIVE,
          purpose: args.data.purpose,
          otpHash: null,
          decisionPollWaMsgId: null,
          attempts: 0,
          maxAttempts: args.data.maxAttempts,
          expiresAt: args.data.expiresAt,
          acceptedAt: null,
          completedAt: null,
          createdAt: new Date()
        };
        sessionSequence += 1;
        sessions.push(session);
        return session;
      },
      findFirst: async (args: any) => {
        const rows = sessions
          .filter((session) => matchesSessionWhere(session, args.where ?? {}))
          .sort((left, right) => {
            if (args.orderBy?.createdAt === 'desc') {
              return right.createdAt.getTime() - left.createdAt.getTime();
            }
            return left.createdAt.getTime() - right.createdAt.getTime();
          });
        const session = rows[0];
        return session ? sessionWithRequester(session) : null;
      },
      findUnique: async (args: any) => {
        const session = sessions.find((row) => row.id === args.where.id);
        return session ? sessionWithRequester(session) : null;
      },
      update: async (args: any) => {
        const session = sessions.find((row) => row.id === args.where.id);
        if (!session) {
          throw new Error(`Missing fake session ${args.where.id}`);
        }
        Object.assign(session, args.data);
        return session;
      },
      updateMany: async (args: any) => {
        const rows = sessions.filter((session) => matchesSessionWhere(session, args.where ?? {}));
        for (const session of rows) {
          Object.assign(session, args.data);
        }
        return { count: rows.length };
      }
    },
    ownerOtpDecisionPoll: {
      create: async (args: any) => {
        const decisionPoll = {
          id: `decision-poll-${decisionPollSequence}`,
          sessionId: args.data.sessionId,
          pollWaMsgId: args.data.pollWaMsgId,
          recipientWid: args.data.recipientWid,
          createdAt: new Date()
        };
        decisionPollSequence += 1;
        decisionPolls.push(decisionPoll);
        return decisionPoll;
      },
      findUnique: async (args: any) => {
        const decisionPoll = decisionPolls.find((row) => row.pollWaMsgId === args.where.pollWaMsgId);
        if (!decisionPoll) {
          return null;
        }
        const session = sessions.find((row) => row.id === decisionPoll.sessionId);
        return {
          ...decisionPoll,
          ...(args.include?.session && session ? { session: sessionWithRequester(session) } : {})
        };
      },
      findMany: async (args: any) => decisionPolls
        .filter((row) => !args.where?.sessionId || row.sessionId === args.where.sessionId)
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    },
    ownerOnboardingBlock: {
      findFirst: async (args: any) => {
        const block = blocks.find((row) => {
          const where = args.where ?? {};
          return (where.identityId === undefined || row.identityId === where.identityId) && (where.active === undefined || row.active === where.active);
        });
        if (!block) {
          return null;
        }
        const identity = identities.find((row) => row.id === block.identityId);
        return {
          ...block,
          ...(identity ? { identity } : {})
        };
      },
      upsert: async (args: any) => {
        const existing = blocks.find((row) => row.identityId === args.where.identityId);
        if (existing) {
          Object.assign(existing, args.update, { updatedAt: new Date() });
          return existing;
        }
        const block = {
          id: `block-${blockSequence}`,
          identityId: args.create.identityId,
          blockedByIdentityId: args.create.blockedByIdentityId ?? null,
          sessionId: args.create.sessionId ?? null,
          reason: args.create.reason ?? null,
          active: args.create.active ?? true,
          createdAt: new Date(),
          updatedAt: new Date()
        };
        blockSequence += 1;
        blocks.push(block);
        return block;
      },
      update: async (args: any) => {
        const block = blocks.find((row) => row.identityId === args.where.identityId);
        if (!block) {
          throw new Error(`Missing fake block for ${args.where.identityId}`);
        }
        Object.assign(block, args.data, { updatedAt: new Date() });
        return block;
      },
      findMany: async () => []
    },
    subowner: {
      findMany: async (args: any) => subowners
        .filter((subowner) => !args.where?.status || subowner.status === args.where.status)
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime())
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db)
  };

  const audit: AuditLogger = {
    record: async (input) => {
      auditRecords.push(input);
    }
  };
  const manager = new OwnerManager(testConfig(), db as PrismaClient, audit);

  return { manager, identities, sessions, blocks, subowners, decisionPolls, auditRecords, addSubowner };
}

function pollVote(pollWaMsgId: string, voterWid: string, optionName: string, optionNumber: number): PollVoteUpdate {
  return {
    pollWaMsgId,
    voterWid,
    selectedOptions: [{ name: optionName, number: optionNumber }],
    selectedOptionIds: [],
    selectedOptionNames: [optionName],
    selectedOptionNumbers: [optionNumber]
  };
}

function testConfig(): AppConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    BOT_INSTANCE_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '.wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    ENABLE_WHATSAPP_RUNTIME: false,
    ALLOW_WA_REBIND_IN_DEV: false,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    CALENDAR_FEED_SECRET_PEPPER: 'test-calendar-secret',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    MEDIA_STORAGE_DIR: './media-storage',
    LOG_LEVEL: 'silent',
    PIWIGO_DEFAULT_BASE_URL: '',
    PIWIGO_DEFAULT_AUTH_MODE: 'api_key'
  };
}
