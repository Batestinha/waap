import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { OtpPurpose, OwnerOtpSessionStatus, PollSelectionRule, type PrismaClient } from '@prisma/client';
import type { AppConfig } from '../src/platform/config/runtimeConfig';
import type { AuditLogger, AuditRecordInput } from '../src/platform/audit/auditLog';
import { OwnerManager } from '../src/platform/governance/owners/ownerManager';
import { IdentityAddressService } from '../src/platform/identity/identityAddressService';
import { I18nService } from '../src/platform/i18n';
import { MockTransportAdapter } from './support/transportTypes';

const NOW = new Date('2026-06-09T12:00:00.000Z');

interface FakeIdentity {
  id: string;
  wid: string;
  displayName: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

interface FakeIdentityAlias {
  id: string;
  identityId: string;
  wid: string;
  kind: string | null;
  source: string | null;
  firstSeenAt: Date;
  lastSeenAt: Date;
}

interface FakeOwnerOtpSession {
  id: string;
  whatsAppAccountId?: string;
  requesterIdentityId: string;
  status: OwnerOtpSessionStatus;
  purpose: OtpPurpose;
  otpHash: string | null;
  attempts: number;
  expiresAt: Date;
  acceptedAt: Date | null;
  completedAt: Date | null;
  createdAt: Date;
  requester?: FakeIdentity;
}

interface FakeOwnerOnboardingBlock {
  id: string;
  whatsAppAccountId?: string;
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
  whatsAppAccountId?: string;
  identityId: string;
  grantedByIdentityId: string | null;
  status: 'ACTIVE' | 'REVOKED';
  revokedAt: Date | null;
  createdAt: Date;
  identity: FakeIdentity;
}

interface FakeWhatsAppSession {
  id: string;
  wid: string | null;
  createdAt: Date;
  firstSeenAt: Date | null;
  lastReadyAt: Date | null;
}

interface FakeWhatsAppAccount {
  id: string;
  whatsAppSessionId: string;
  createdAt: Date;
  firstSeenAt: Date | null;
  lastReadyAt: Date | null;
}

interface FakeRuntimeBinding {
  id: string;
  whatsAppSessionId: string;
  whatsAppAccountId: string;
  createdAt: Date;
  lastReadyAt?: Date | null;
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
        requesterIdentityId: 'identity-1',
        requesterWid: 'requester@s.whatsapp.net'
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

    await expect(fixture.manager.blockNewOwnerSession('identity-2', requested.session.sessionId)).resolves.toEqual({
      requesterIdentityId: 'identity-1',
      requesterWid: 'requester@s.whatsapp.net'
    });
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
    await fixture.manager.blockNewOwnerSession('identity-2', requested.session.sessionId);

    await expect(fixture.manager.unblockNewOwnerRequester('identity-2', 'requester@c.us')).resolves.toBe(true);
    const retried = await fixture.manager.requestNewOwnerSession('requester@c.us');

    expect(fixture.blocks[0]?.active).toBe(false);
    expect(retried.status).toBe('cooldown');
    expect(fixture.auditRecords.some((row) => row.action === 'owner.new_owner_requester.unblocked')).toBe(true);
  });

  it('uses the stable bound-owner identity when revoking a subowner', async () => {
    const fixture = createOwnerManagerFixture();
    const owner = fixture.ensureIdentity('owner@c.us');
    const target = fixture.addSubowner('target@c.us');

    await expect(fixture.manager.revokeSubownerByOwner(owner.id, 'target@c.us')).resolves.toBe(true);

    expect(owner.wid).toBe('owner@c.us');
    expect(target.status).toBe('REVOKED');
    expect(fixture.auditRecords.some((row) => row.action === 'owner.subowner.revoked')).toBe(true);
  });

  it('sends flow prompts to the bound owner and active subowners', async () => {
    const fixture = createOwnerManagerFixture();
    fixture.addSubowner('subowner@c.us');

    await expect(fixture.manager.getOwnerIdentityId()).resolves.toBe('identity-2');
    await expect(fixture.manager.listOwnerDecisionRecipients()).resolves.toEqual([
      { identityId: 'identity-2', wid: 'owner@s.whatsapp.net' },
      { identityId: 'identity-1', wid: 'subowner@s.whatsapp.net' }
    ]);
  });

  it('applies a generic owner onboarding decision lock and grants subowner access', async () => {
    const fixture = createOwnerManagerFixture();
    fixture.addSubowner('subowner@c.us');
    const requested = await fixture.manager.requestNewOwnerSession('requester@c.us');
    if (requested.status !== 'created') {
      throw new Error('expected created session');
    }

    const transport = new MockTransportAdapter();
    await expect(fixture.manager.handleFlowPromptLock({
      flowPromptId: 'flow-prompt-1',
      purpose: 'owner.onboarding',
      subjectType: 'OwnerOtpSession',
      subjectId: requested.session.sessionId,
      voterIdentityId: 'identity-1',
      voterWid: 'subowner@c.us',
      selectedOptions: [{ id: 'approve', label: 'Approve', number: 1 }],
      selectionRule: PollSelectionRule.SINGLE
    }, transport)).resolves.toBe(true);

    expect(fixture.sessions[0]).toMatchObject({
      status: OwnerOtpSessionStatus.COMPLETED,
      requesterIdentityId: 'identity-2',
      otpHash: null
    });
    expect(fixture.subowners).toEqual([
      expect.objectContaining({ identityId: 'identity-1', status: 'ACTIVE' }),
      expect.objectContaining({ identityId: 'identity-2', grantedByIdentityId: 'identity-1', status: 'ACTIVE' })
    ]);
    expect(fixture.accessRecords).toEqual([
      expect.objectContaining({
        identityId: 'identity-2',
        plane: 'BOT_ADMIN',
        sourceKind: 'SUBOWNER',
        sourceId: requested.session.sessionId,
        active: true
      })
    ]);
    expect(transport.sentMessages).toHaveLength(1);
    expect(transport.sentMessages[0]).toMatchObject({
      chatId: 'requester@s.whatsapp.net',
      kind: 'text',
      payload: { text: 'Subowner request approved. You are now an active subowner.' }
    });
    expect(fixture.auditRecords).toEqual(expect.arrayContaining([
      expect.objectContaining({
        action: 'owner.new_owner_session.accepted',
        metadataJson: expect.objectContaining({ whatsAppAccountId: 'test-bot', directGrant: true })
      })
    ]));

    await fixture.manager.handleFlowPromptLock({
      flowPromptId: 'flow-prompt-1',
      purpose: 'owner.onboarding',
      subjectType: 'OwnerOtpSession',
      subjectId: requested.session.sessionId,
      voterIdentityId: 'identity-3',
      voterWid: 'owner@c.us',
      selectedOptions: [{ id: 'block', label: 'Block', number: 3 }],
      selectionRule: PollSelectionRule.SINGLE
    }, transport);

    expect(transport.sentMessages).toHaveLength(1);
    expect(fixture.blocks).toHaveLength(0);
  });

  it('binds the reported authoritative transport account', async () => {
    const fixture = createBotReadyFixture();

    await fixture.manager.handleBotReady('351920121402@c.us');

    expect(fixture.runtimeBindings.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      whatsAppSessionId: 'test-bot',
      whatsAppAccountId: 'test-bot'
    });
    expect(fixture.runtimeEvents[0]).toBe('runtimeBinding.upsert:test-bot');
    expect(fixture.whatsAppSessions.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      wid: '351920121402@c.us',
      firstSeenAt: null,
      readyAt: NOW,
      state: 'READY'
    });
    expect(fixture.whatsAppAccounts.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      firstSeenAt: null,
      lastReadyAt: NOW
    });
    expect(fixture.auditRecords.some((row) => row.action === 'owner.bound')).toBe(true);
  });

  it('rejects live WhatsApp startup without a runtime binding', async () => {
    const fixture = createBotReadyFixture({
      config: {
        RUNTIME_BINDING_ID: ''
      }
    });

    await expect(fixture.manager.handleBotReady('351920121402@c.us')).rejects.toThrow('RUNTIME_BINDING_ID');
  });

  it('does not keep a runtime path for replacing obsolete mock owner bindings', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: 'bot@mock',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });

    await expect(fixture.manager.handleBotReady('351920121402@c.us')).rejects.toThrow(
      'WhatsApp session is bound to bot@mock'
    );
    expect(fixture.whatsAppSessions[0]?.wid).toBe('bot@mock');
    expect(fixture.auditRecords).toEqual([]);
  });

  it('rebinds the session when the transport reports another address for the same authoritative identity', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: '351920121402@c.us',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });
    await fixture.manager.handleBotReady('351920121402@c.us');
    const botIdentity = fixture.identities.find((identity) => identity.wid === '351920121402@c.us');
    if (!botIdentity) throw new Error('expected bot identity fixture');
    fixture.identityAliases.push({
      id: 'alias-lid',
      identityId: botIdentity.id,
      wid: '118000720031768@lid',
      kind: 'lid',
      source: 'whatsmeow',
      firstSeenAt: NOW,
      lastSeenAt: NOW
    });

    await expect(fixture.manager.handleBotReady('118000720031768@lid')).resolves.toBeUndefined();

    expect(fixture.whatsAppSessions[0]?.wid).toBe('118000720031768@lid');
    expect(fixture.auditRecords).toContainEqual(expect.objectContaining({
      action: 'owner.rebound.identity_alias',
      targetJson: {
        previousWid: '351920121402@c.us',
        botWid: '118000720031768@lid'
      }
    }));
  });

  it('allows a live WhatsApp binding already claimed by another account', async () => {
    const fixture = createBotReadyFixture();
    fixture.whatsAppSessions.push({
      id: 'other-bot',
      wid: '351920121402@c.us',
      createdAt: NOW,
      firstSeenAt: NOW,
      lastReadyAt: NOW
    });

    await expect(fixture.manager.handleBotReady('351920121402@c.us')).resolves.toBeUndefined();
    expect(fixture.whatsAppSessions.find((row) => row.id === 'test-bot')).toMatchObject({
      id: 'test-bot',
      wid: '351920121402@c.us',
      state: 'READY'
    });
    expect(fixture.whatsAppSessions.find((row) => row.id === 'other-bot')?.wid).toBe('351920121402@c.us');
  });

  it('clears the account binding when unpairing', async () => {
    const fixture = createBotReadyFixture({
      whatsAppSession: {
        id: 'test-bot',
        wid: '351920121402@c.us',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      },
      whatsAppAccount: {
        id: 'test-bot',
        whatsAppSessionId: 'test-bot',
        createdAt: NOW,
        firstSeenAt: NOW,
        lastReadyAt: NOW
      }
    });

    await expect(fixture.manager.clearWhatsAppSessionBinding('operator-console@system')).resolves.toBe('351920121402@c.us');

    expect(fixture.whatsAppSessions[0]?.wid).toBeNull();
    expect(fixture.auditRecords).toEqual([
      expect.objectContaining({
        action: 'owner.unbound',
        targetJson: { previousWid: '351920121402@c.us' },
        metadataJson: {
          whatsAppSessionId: 'test-bot',
          whatsAppAccountId: 'test-bot',
          actorWid: 'operator-console@system'
        }
      })
    ]);
  });
});

function createOwnerManagerFixture() {
  const identities: FakeIdentity[] = [];
  const identityAliases: FakeIdentityAlias[] = [];
  const sessions: FakeOwnerOtpSession[] = [];
  const blocks: FakeOwnerOnboardingBlock[] = [];
  const subowners: FakeSubowner[] = [];
  const accessRecords: any[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let identitySequence = 1;
  let sessionSequence = 1;
  let blockSequence = 1;
  let accessRecordSequence = 1;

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

  function identityWithInclude(identity: FakeIdentity, include: any): any {
    return {
      ...identity,
      ...(include?.subowner ? { subowner: subowners.find((subowner) => subowner.identityId === identity.id) ?? null } : {}),
      ...(include?.aliases ? { aliases: identityAliases.filter((alias) => alias.identityId === identity.id) } : {})
    };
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
      whatsAppAccountId: 'test-bot',
      identityId: identity.id,
      grantedByIdentityId: null,
      status: 'ACTIVE' as const,
      revokedAt: null,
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

  function identityIdFromCompositeWhere(where: any): string | undefined {
    return where?.whatsAppAccountId_identityId?.identityId ?? where?.identityId;
  }

  const db: any = {
    $executeRaw: async () => 1,
    waIdentity: {
      upsert: async (args: any) => ensureIdentity(args.where.wid, args.create.displayName),
      create: async (args: any) => ensureIdentity(args.data.wid, args.data.displayName),
      update: async (args: any) => {
        const identity = identities.find((row) => row.id === args.where.id);
        if (!identity) {
          throw new Error(`Missing fake identity ${args.where.id}`);
        }
        Object.assign(identity, args.data);
        return identity;
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        const identity = identities.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid);
        return identity ? identityWithInclude(identity, args.include) : null;
      },
      findUnique: async (args: any) => {
        const identity = identities.find((row) => row.wid === args.where.wid || row.id === args.where.id);
        if (!identity) {
          return null;
        }
        return identityWithInclude(identity, args.include);
      },
      findMany: async (args: any) => identities.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid))
    },
    waIdentityAlias: {
      findMany: async (args: any) => identityAliases.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid)),
      findUnique: async (args: any) => {
        const alias = identityAliases.find((row) => row.wid === args.where.wid);
        if (!alias) {
          return null;
        }
        const identity = identities.find((row) => row.id === alias.identityId);
        return {
          ...alias,
          ...(args.include?.identity && identity ? { identity } : {})
        };
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        const alias = identityAliases.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid);
        if (!alias) {
          return null;
        }
        const identity = identities.find((row) => row.id === alias.identityId);
        return {
          ...alias,
          ...(args.include?.identity && identity ? { identity } : {})
        };
      },
      upsert: async (args: any) => {
        const existing = identityAliases.find((row) => row.wid === args.where.wid);
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          identityId: args.create.identityId,
          wid: args.create.wid,
          kind: args.create.kind ?? null,
          source: args.create.source ?? null,
          firstSeenAt: args.create.firstSeenAt,
          lastSeenAt: args.create.lastSeenAt
        };
        identityAliases.push(alias);
        return alias;
      },
      create: async (args: any) => {
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          ...args.data
        };
        identityAliases.push(alias);
        return alias;
      },
      update: async (args: any) => {
        const alias = identityAliases.find((row) => row.id === args.where.id);
        if (!alias) throw new Error(`Missing fake alias ${args.where.id}`);
        Object.assign(alias, args.data);
        return alias;
      }
    },
    whatsAppSession: {
      findUnique: async () => ({ id: 'test-bot', wid: 'owner@c.us' })
    },
    whatsAppAccount: {
      findUnique: async () => ({ id: 'test-bot', whatsAppSessionId: 'test-bot' })
    },
    ownerOtpSession: {
      create: async (args: any) => {
        const session: FakeOwnerOtpSession = {
          id: `session-${sessionSequence}`,
          whatsAppAccountId: args.data.whatsAppAccountId,
          requesterIdentityId: args.data.requesterIdentityId,
          status: OwnerOtpSessionStatus.ACTIVE,
          purpose: args.data.purpose,
          otpHash: null,
          attempts: 0,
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
        const identityId = identityIdFromCompositeWhere(args.where);
        const existing = blocks.find((row) => row.identityId === identityId);
        if (existing) {
          Object.assign(existing, args.update, { updatedAt: new Date() });
          return existing;
        }
        const block = {
          id: `block-${blockSequence}`,
          whatsAppAccountId: args.create.whatsAppAccountId,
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
        const identityId = identityIdFromCompositeWhere(args.where);
        const block = blocks.find((row) => row.identityId === identityId);
        if (!block) {
          throw new Error(`Missing fake block for ${identityId}`);
        }
        Object.assign(block, args.data, { updatedAt: new Date() });
        return block;
      },
      findMany: async () => []
    },
    subowner: {
      findUnique: async (args: any) => {
        const identityId = identityIdFromCompositeWhere(args.where);
        return subowners.find((row) => row.identityId === identityId) ?? null;
      },
      findMany: async (args: any) => subowners
        .filter((subowner) => !args.where?.status || subowner.status === args.where.status)
        .sort((left, right) => left.createdAt.getTime() - right.createdAt.getTime()),
      upsert: async (args: any) => {
        const identityId = identityIdFromCompositeWhere(args.where);
        const identity = identities.find((row) => row.id === identityId);
        if (!identity) {
          throw new Error(`Missing fake identity ${identityId}`);
        }
        const existing = subowners.find((row) => row.identityId === identityId);
        if (existing) {
          Object.assign(existing, args.update, { identity });
          return existing;
        }
        const subowner = {
          whatsAppAccountId: args.create.whatsAppAccountId,
          identityId: args.create.identityId,
          grantedByIdentityId: args.create.grantedByIdentityId ?? null,
          status: args.create.status ?? 'ACTIVE',
          revokedAt: args.create.revokedAt ?? null,
          createdAt: new Date(),
          identity
        };
        subowners.push(subowner);
        return subowner;
      },
      update: async (args: any) => {
        const identityId = identityIdFromCompositeWhere(args.where);
        const subowner = subowners.find((row) => row.identityId === identityId);
        if (!subowner) {
          throw new Error(`Missing fake subowner ${identityId}`);
        }
        Object.assign(subowner, args.data);
        return subowner;
      }
    },
    identityAccessRecord: {
      findFirst: async (args: any) => accessRecords.find((record) => {
        const where = args.where ?? {};
        return (
          (!where.identityId || record.identityId === where.identityId) &&
          (!where.plane || record.plane === where.plane) &&
          (!where.sourceKind || record.sourceKind === where.sourceKind) &&
          (where.sourceId === undefined || record.sourceId === where.sourceId) &&
          (where.scopeId === undefined || record.scopeId === where.scopeId) &&
          (where.groupId === undefined || record.groupId === where.groupId)
        );
      }) ?? null,
      create: async (args: any) => {
        const record = {
          id: `access-${accessRecordSequence}`,
          ...args.data
        };
        accessRecordSequence += 1;
        accessRecords.push(record);
        return record;
      },
      update: async (args: any) => {
        const record = accessRecords.find((row) => row.id === args.where.id);
        if (!record) {
          throw new Error(`Missing fake access record ${args.where.id}`);
        }
        Object.assign(record, args.data);
        return record;
      },
      updateMany: async (args: any) => {
        let count = 0;
        for (const record of accessRecords) {
          const where = args.where ?? {};
          if (
            (!where.identityId || record.identityId === where.identityId) &&
            (!where.plane || record.plane === where.plane) &&
            (!where.sourceKind || record.sourceKind === where.sourceKind) &&
            (where.active === undefined || record.active === where.active)
          ) {
            Object.assign(record, args.data);
            count += 1;
          }
        }
        return { count };
      }
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db)
  };

  const audit: AuditLogger = {
    record: async (input) => {
      auditRecords.push(input);
    }
  };
  const identityAddresses = providerBackedIdentityService(db as PrismaClient);
  const manager = new OwnerManager(testConfig(), db as PrismaClient, audit, new I18nService(), identityAddresses);

  return { manager, identities, identityAliases, sessions, blocks, subowners, accessRecords, auditRecords, addSubowner, ensureIdentity };
}

function createBotReadyFixture(input: {
  config?: Partial<AppConfig>;
  whatsAppSession?: FakeWhatsAppSession;
  whatsAppAccount?: FakeWhatsAppAccount;
} = {}) {
  const identities: FakeIdentity[] = [];
  const identityAliases: FakeIdentityAlias[] = [];
  const whatsAppSessions: FakeWhatsAppSession[] = input.whatsAppSession ? [{ ...input.whatsAppSession }] : [];
  const whatsAppAccounts: FakeWhatsAppAccount[] = input.whatsAppAccount ? [{ ...input.whatsAppAccount }] : [];
  const runtimeBindings: FakeRuntimeBinding[] = [];
  const runtimeEvents: string[] = [];
  const accessRecords: any[] = [];
  const auditRecords: AuditRecordInput[] = [];
  let identitySequence = 1;
  let accessRecordSequence = 1;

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

  const db: any = {
    $executeRaw: async () => 1,
    waIdentity: {
      upsert: async (args: any) => ensureIdentity(args.where.wid, args.create.displayName),
      create: async (args: any) => ensureIdentity(args.data.wid, args.data.displayName),
      update: async (args: any) => {
        const identity = identities.find((row) => row.id === args.where.id);
        if (!identity) {
          throw new Error(`Missing fake identity ${args.where.id}`);
        }
        Object.assign(identity, args.data);
        return identity;
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        return identities.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid) ?? null;
      },
      findUnique: async (args: any) => identities.find((row) => row.wid === args.where.wid || row.id === args.where.id) ?? null,
      findMany: async (args: any) => identities.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid))
    },
    waIdentityAlias: {
      findMany: async (args: any) => identityAliases.filter((row) => (args.where?.wid?.in ?? []).includes(row.wid)),
      findUnique: async (args: any) => {
        const alias = identityAliases.find((row) => row.wid === args.where.wid);
        const identity = alias ? identities.find((row) => row.id === alias.identityId) : null;
        return alias ? { ...alias, ...(args.include?.identity && identity ? { identity } : {}) } : null;
      },
      findFirst: async (args: any) => {
        const inWids = args.where?.wid?.in;
        const alias = identityAliases.find((row) => Array.isArray(inWids) ? inWids.includes(row.wid) : row.wid === args.where?.wid);
        const identity = alias ? identities.find((row) => row.id === alias.identityId) : null;
        return alias ? { ...alias, ...(args.include?.identity && identity ? { identity } : {}) } : null;
      },
      upsert: async (args: any) => {
        const existing = identityAliases.find((row) => row.wid === args.where.wid);
        if (existing) {
          Object.assign(existing, args.update);
          return existing;
        }
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          identityId: args.create.identityId,
          wid: args.create.wid,
          kind: args.create.kind ?? null,
          source: args.create.source ?? null,
          firstSeenAt: args.create.firstSeenAt,
          lastSeenAt: args.create.lastSeenAt
        };
        identityAliases.push(alias);
        return alias;
      },
      create: async (args: any) => {
        const alias = {
          id: `alias-${identityAliases.length + 1}`,
          ...args.data
        };
        identityAliases.push(alias);
        return alias;
      },
      update: async (args: any) => {
        const alias = identityAliases.find((row) => row.id === args.where.id);
        if (!alias) throw new Error(`Missing fake alias ${args.where.id}`);
        Object.assign(alias, args.data);
        return alias;
      }
    },
    identityAccessRecord: {
      findFirst: async () => null,
      create: async (args: any) => {
        if (!runtimeBindings.some((row) => row.id === args.data.runtimeBindingId)) {
          throw new Error(`Missing fake runtime binding ${args.data.runtimeBindingId}`);
        }
        runtimeEvents.push(`access.create:${args.data.runtimeBindingId}`);
        const record = {
          id: `access-${accessRecordSequence}`,
          ...args.data
        };
        accessRecordSequence += 1;
        accessRecords.push(record);
        return record;
      },
      update: async () => {
        throw new Error('Unexpected fake access record update');
      }
    },
    whatsAppSession: {
      findUnique: async (args: any) => whatsAppSessions.find((row) => row.id === args.where.id) ?? null,
      findFirst: async (args: any) => {
        const wid = args.where?.wid;
        const excludedId = args.where?.id?.not;
        return whatsAppSessions.find((row) =>
          row.wid === wid &&
          (!excludedId || row.id !== excludedId)
        ) ?? null;
      },
      findUniqueOrThrow: async (args: any) => {
        const account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) throw new Error(`Missing fake WhatsApp session ${args.where.id}`);
        return account;
      },
      upsert: async (args: any) => {
        let account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) {
          account = {
            id: args.create.id,
            wid: args.create.wid ?? null,
            createdAt: new Date(),
            firstSeenAt: args.create.firstSeenAt ?? null,
            lastReadyAt: args.create.lastReadyAt ?? null
          };
          whatsAppSessions.push(account);
        }
        Object.assign(account, args.update ?? {});
        return account;
      },
      update: async (args: any) => {
        const account = whatsAppSessions.find((row) => row.id === args.where.id);
        if (!account) throw new Error(`Missing fake WhatsApp session ${args.where.id}`);
        Object.assign(account, args.data);
        return account;
      }
    },
    whatsAppAccount: {
      findUnique: async (args: any) => whatsAppAccounts.find((row) => row.id === args.where.id) ?? null,
      upsert: async (args: any) => {
        let instance = whatsAppAccounts.find((row) => row.id === args.where.id);
        if (!instance) {
          instance = {
            id: args.create.id,
            whatsAppSessionId: args.create.whatsAppSessionId,
            createdAt: new Date(),
            firstSeenAt: args.create.firstSeenAt ?? null,
            lastReadyAt: args.create.lastReadyAt ?? null
          };
          whatsAppAccounts.push(instance);
        }
        Object.assign(instance, args.update ?? {});
        return instance;
      },
      create: async (args: any) => {
        const instance = {
          id: args.data.id,
          whatsAppSessionId: args.data.whatsAppSessionId,
          createdAt: new Date(),
          firstSeenAt: args.data.firstSeenAt ?? null,
          lastReadyAt: args.data.lastReadyAt ?? null
        };
        whatsAppAccounts.push(instance);
        return instance;
      },
      update: async (args: any) => {
        const instance = whatsAppAccounts.find((row) => row.id === args.where.id);
        if (!instance) {
          throw new Error(`Missing fake account ${args.where.id}`);
        }
        Object.assign(instance, args.data);
        return instance;
      }
    },
    runtimeBinding: {
      findUnique: async (args: any) => runtimeBindings.find((row) => row.id === args.where.id) ?? null,
      upsert: async (args: any) => {
        runtimeEvents.push(`runtimeBinding.upsert:${args.where.id}`);
        let binding = runtimeBindings.find((row) => row.id === args.where.id);
        if (!binding) {
          binding = {
            id: args.create.id,
            whatsAppSessionId: args.create.whatsAppSessionId,
            whatsAppAccountId: args.create.whatsAppAccountId,
            createdAt: new Date(),
            lastReadyAt: null
          };
          runtimeBindings.push(binding);
        }
        Object.assign(binding, args.update ?? {});
        return binding;
      },
      update: async (args: any) => {
        const binding = runtimeBindings.find((row) => row.id === args.where.id);
        if (!binding) {
          throw new Error(`Missing fake runtime binding ${args.where.id}`);
        }
        Object.assign(binding, args.data);
        return binding;
      }
    },
    $transaction: async (callback: (tx: unknown) => Promise<unknown>) => callback(db)
  };

  const audit: AuditLogger = {
    record: async (record) => {
      auditRecords.push(record);
    }
  };
  const identityAddresses = providerBackedIdentityService(db as PrismaClient);
  const manager = new OwnerManager(
    { ...testConfig(), ...input.config },
    db as PrismaClient,
    audit,
    new I18nService(),
    identityAddresses
  );

  return {
    manager,
    identities,
    identityAliases,
    whatsAppSessions,
    whatsAppAccounts,
    runtimeBindings,
    runtimeEvents,
    accessRecords,
    auditRecords
  };
}

function providerBackedIdentityService(db: PrismaClient): IdentityAddressService {
  const identityAddresses = new IdentityAddressService(db);
  identityAddresses.bindSource({
    getContactAliases: async (wid) => [wid]
  });
  return identityAddresses;
}

function testConfig(): AppConfig {
  return {
    NODE_ENV: 'test',
    DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
    REDIS_URL: 'redis://localhost:6379',
    WHATSAPP_SESSION_ID: 'test-bot',
    RUNTIME_BINDING_ID: 'test-bot',
    WHATSAPP_ACCOUNT_ID: 'test-bot',
    WA_AUTH_STRATEGY: 'local',
    WA_LOCAL_AUTH_PATH: '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'pairing_code',
    WA_PAIRING_PHONE_NUMBER: '',
    WA_PAIRING_CODE_SHOW_NOTIFICATION: true,
    WA_PAIRING_CODE_INTERVAL_MS: 180000,
    WA_PRIMARY_TRANSPORT_PROVIDER: 'whatsmeow',
    WA_WHATSMEOW_DAEMON_URL: 'http://127.0.0.1:32145',
    WA_WHATSMEOW_DAEMON_COMMAND: '/usr/local/bin/wabp-whatsmeow-daemon',
    WA_WHATSMEOW_STORE_DSN: '',
    WA_WHATSMEOW_RESET_AUTH_ON_START: false,
    WA_WEB_FEATURE_IDLE_TIMEOUT_MS: 300000,
    WA_WEB_FEATURE_START_TIMEOUT_MS: 120000,
    WA_TRANSPORT_RAW_ERROR_LOG: 'off',
    WA_TRANSPORT_RAW_ERROR_LOG_MAX_BYTES: 20000,
    WA_REMOTE_AUTH_STORE_MODULE: '',
    WA_REMOTE_AUTH_BACKUP_INTERVAL_MS: 300000,
    APP_HOST: '127.0.0.1',
    APP_PORT: 3000,
    APP_BASE_URL: 'http://localhost:3000',
    PIWIGO_GALLERY_DEFAULT_BASE_URL: '',
    TOPOMARE_OIDC_ISSUER: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID: '',
    TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_SECRET_FILE: '',
    TOPOMARE_WABP_PROVIDER_NAMESPACE: '',
    TOPOMARE_PIWIGO_PROVIDER_NAMESPACE: '',
    PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE: '',
    TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
    TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '',
    TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
    TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
    TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
    TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500,
    topomareWabpGalleryServiceOidcClientSecret: '',
    piwigoCalendarPublicationSecret: '',
    topomareMfaWhatsappBearerToken: '',
    topomareMfaWhatsappFingerprintKey: '',
    BOT_INTERNAL_ADMIN_TOKEN: '',
    BOT_INTERNAL_ADMIN_TOKEN_FILE: '',
    SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
    MEDIA_STORAGE_DIR: '/app/data/media-storage',
    PLUGIN_INSTALL_DIR: '/app/data/plugin-installations',
    PLUGIN_DATABASE_DIR: '/app/data/plugin-databases',
    PLUGIN_OFFICIAL_REGISTRY_URL: '',
    PLUGIN_DISABLE_OFFICIAL_REGISTRY: false,
    PLUGIN_REGISTRY_INDEX_PATHS: [],
    PLUGIN_ALLOW_SIDELOAD: false,
    PLUGIN_ALLOW_LOCAL_DEV: false,
    PLUGIN_ALLOW_UNVERIFIED_LOAD: false,
    PLUGIN_MAX_PACKAGE_BYTES: 52428800,
    CHAT_ARCHIVE_RETENTION_DAYS: 90,
    LOG_LEVEL: 'silent'
  };
}
