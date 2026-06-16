import { KnownAccessPlane } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { CommandGuard } from '../src/adminBot/router/commandGuard';
import { resolveCommandMetadata } from '../src/adminBot/router/commandMetadata';
import { MockTransportAdapter, type NormalizedMessage } from '../src/platform/transport/transportTypes';

describe('CommandGuard principal authorization', () => {
  it('allows bound-owner principal through actor aliases', async () => {
    const db = principalDb({
      boundOwner: { id: 'bot-1' },
      activeSubownerIdentity: null
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context({
      actor: { wid: 'owner-lid@lid', aliases: ['owner-lid@lid', 'owner@c.us'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'bound_owner'
    }))).resolves.toMatchObject({ allowed: true });

    expect(db.botInstance.findFirst).toHaveBeenCalledWith({
      where: { id: 'local-dev', boundWid: { in: ['owner-lid@lid', 'owner@c.us'] } }
    });
  });

  it('allows bound-owner principal through stored identity aliases', async () => {
    const db = principalDb({
      boundOwner: (args: { where: { boundWid: { in: string[] } } }) =>
        args.where.boundWid.in.includes('owner@c.us') ? { id: 'bot-1' } : null,
      activeSubownerIdentity: {
        wid: 'owner@c.us',
        aliases: [{ wid: 'owner-lid@lid' }],
        subowner: null
      }
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context({
      actor: { wid: 'owner-lid@lid', aliases: ['owner-lid@lid'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'bound_owner'
    }))).resolves.toMatchObject({ allowed: true });

    expect(db.botInstance.findFirst).toHaveBeenCalledWith({
      where: { id: 'local-dev', boundWid: { in: ['owner-lid@lid', 'owner@c.us'] } }
    });
  });

  it('allows active-subowner principal through identity aliases', async () => {
    const db = principalDb({
      boundOwner: null,
      activeSubownerIdentity: { subowner: { status: 'ACTIVE' } }
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context({
      actor: { wid: 'subowner@lid', aliases: ['subowner@lid', 'subowner@c.us'], fromMe: false }
    }), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: 'active_subowner'
    }))).resolves.toMatchObject({ allowed: true });
  });

  it('denies when none of the accepted principals match', async () => {
    const db = principalDb({
      boundOwner: null,
      activeSubownerIdentity: null
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context(), resolveCommandMetadata({
      plane: 'system',
      mutation: 'none',
      requiredPrincipal: ['bound_owner', 'active_subowner']
    }))).resolves.toEqual({
      allowed: false,
      reason: 'core.guard.principalUnauthorized'
    });
  });
});

describe('CommandGuard permission authorization', () => {
  it('allows permission-gated bot-admin commands through an active bot-admin access record', async () => {
    const db = permissionDb({
      identity: identity({ id: 'identity-admin', wid: 'admin@lid' }),
      botAdminAccessRecord: true
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context({
      actor: { wid: 'admin@lid', aliases: ['admin@lid'], fromMe: false }
    }), resolveCommandMetadata(botAdminPermissionMetadata())))
      .resolves.toMatchObject({ allowed: true, scopeId: 'scope-global' });

    expect(db.identityAccessRecord.findMany).toHaveBeenCalledWith({
      where: {
        botInstanceId: 'local-dev',
        identityId: 'identity-admin',
        active: true,
        AND: [{ OR: [{ scopeId: 'scope-global' }, { scopeId: null }] }]
      }
    });
  });

  it('includes resolved scope details when a permission check denies access', async () => {
    const db = permissionDb({
      identity: identity({ id: 'identity-user', wid: 'user@c.us' })
    });
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(context(), resolveCommandMetadata(permissionMetadata())))
      .resolves.toEqual({
        allowed: false,
        reason: 'No role or override grants permission.inspect.',
        scopeId: 'scope-global',
        targets: {},
        remainingArgs: []
      });
  });
});

describe('CommandGuard community scope authorization', () => {
  it('uses the inherited community scope for group commands', async () => {
    const db = {
      groupRegistry: {
        findUnique: vi.fn(async ({ where }: {
          where: { botInstanceId_chatId: { chatId: string } };
        }) => {
          const chatId = where.botInstanceId_chatId.chatId;
          if (chatId === 'child@g.us') {
            return {
              id: 'child-group',
              chatId,
              enrollmentStatus: 'ENROLLED',
              managementMode: 'MANAGE',
              communityMetadata: {
                linkedParentChatId: 'community@g.us'
              },
              scopes: [
                { scopeId: 'child-scope' }
              ]
            };
          }
          if (chatId === 'community@g.us') {
            return {
              id: 'community-group',
              chatId,
              communityPolicy: {
                enabled: true,
                communityScopeId: 'community-scope',
                communityScope: {
                  id: 'community-scope',
                  botInstanceId: 'local-dev'
                }
              }
            };
          }
          return null;
        })
      }
    };
    const guard = new CommandGuard(db as never);

    await expect(guard.authorize(groupContext(), resolveCommandMetadata({
      plane: 'group_operation',
      mutation: 'none'
    }))).resolves.toMatchObject({
      allowed: true,
      scopeId: 'community-scope',
      groupId: 'child-group',
      groupWid: 'child@g.us',
      managementMode: 'MANAGE'
    });
  });
});

function principalDb(input: {
  boundOwner: unknown | ((args: { where: { boundWid: { in: string[] } } }) => unknown);
  activeSubownerIdentity: unknown;
}) {
  return {
    scope: {
      findFirst: vi.fn(async () => ({ id: 'scope-1' }))
    },
    botInstance: {
      findFirst: vi.fn(async (args) =>
        typeof input.boundOwner === 'function' ? input.boundOwner(args) : input.boundOwner
      )
    },
    waIdentity: {
      findFirst: vi.fn(async () => input.activeSubownerIdentity)
    }
  };
}

function permissionDb(input: {
  identity: ReturnType<typeof identity>;
  botAdminAccessRecord?: boolean | undefined;
}) {
  return {
    scope: {
      findFirst: vi.fn(async () => ({ id: 'scope-global' }))
    },
    waIdentity: {
      findUnique: vi.fn(async ({ where }: { where: { wid?: string; id?: string } }) => {
        if (where.id === input.identity.id || where.wid === input.identity.wid) {
          return input.identity;
        }
        return null;
      }),
      findFirst: vi.fn(async ({ where }: { where: { wid?: { in?: string[] } } }) => {
        if (where.wid?.in?.includes(input.identity.wid)) {
          return input.identity;
        }
        return null;
      })
    },
    waIdentityAlias: {
      findUnique: vi.fn(async () => null),
      findFirst: vi.fn(async () => null)
    },
    botInstance: {
      findFirst: vi.fn(async () => null)
    },
    roleAssignment: {
      findMany: vi.fn(async () => [])
    },
    permissionOverride: {
      findFirst: vi.fn(async () => null),
      findMany: vi.fn(async () => [])
    },
    identityAccessRecord: {
      findMany: vi.fn(async () =>
        input.botAdminAccessRecord ? [{ id: 'access-1', plane: KnownAccessPlane.BOT_ADMIN }] : []
      ),
      findFirst: vi.fn(async () =>
        input.botAdminAccessRecord ? { id: 'access-1', plane: KnownAccessPlane.BOT_ADMIN } : null
      )
    },
    permission: {
      findUnique: vi.fn(async ({ where }: { where: { action: string } }) => ({
        id: `permission-${where.action}`,
        action: where.action
      }))
    },
    pluginInstance: {
      findUnique: vi.fn(async () => null)
    }
  };
}

function permissionMetadata() {
  return {
    plane: 'system' as const,
    interaction: 'private_same_chat' as const,
    permission: 'permission.inspect',
    auditAction: 'scope.inspect',
    mutation: 'none' as const
  };
}

function botAdminPermissionMetadata() {
  return {
    ...permissionMetadata(),
    plane: 'bot_admin' as const,
    requiredAccessPlane: 'bot_admin' as const
  };
}

function identity(input: { id: string; wid: string }) {
  return {
    id: input.id,
    wid: input.wid,
    displayName: null,
    firstSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    lastSeenAt: new Date('2026-06-10T00:00:00.000Z'),
    aliases: [],
    subowner: null
  };
}

function context(input: {
  actor?: { wid: string; aliases: string[]; fromMe: boolean } | undefined;
} = {}) {
  return {
    message: message(),
    command: {
      namespace: 'test',
      subcommand: 'principal',
      args: [],
      rawArgs: 'principal',
      mentions: [],
      rawBody: '/test principal'
    },
    transport: new MockTransportAdapter(),
    actor: input.actor,
    locale: 'en',
    t: (key: string) => key
  };
}

function groupContext() {
  return {
    ...context(),
    message: groupMessage()
  };
}

function message(): NormalizedMessage {
  return {
    id: 'message-1',
    chatId: 'user@c.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-10T00:00:00.000Z'),
    type: 'chat',
    body: '/test principal',
    hasMedia: false,
    links: [],
    mentionedWids: [],
    context: 'private'
  };
}

function groupMessage(): NormalizedMessage {
  return {
    ...message(),
    chatId: 'child@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    context: 'group'
  };
}
