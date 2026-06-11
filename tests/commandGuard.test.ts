import { describe, expect, it, vi } from 'vitest';
import { CommandGuard } from '../src/router/commandGuard';
import { resolveCommandMetadata } from '../src/router/commandMetadata';
import { MockTransportAdapter, type NormalizedMessage } from '../src/wa/transportTypes';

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
      requiredPrincipal: 'bound_owner'
    }))).resolves.toMatchObject({ allowed: true });

    expect(db.botInstance.findFirst).toHaveBeenCalledWith({
      where: { boundWid: { in: ['owner-lid@lid', 'owner@c.us'] } }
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
      requiredPrincipal: ['bound_owner', 'active_subowner']
    }))).resolves.toEqual({
      allowed: false,
      reason: 'core.guard.principalUnauthorized'
    });
  });
});

function principalDb(input: {
  boundOwner: unknown;
  activeSubownerIdentity: unknown;
}) {
  return {
    scope: {
      findFirst: vi.fn(async () => ({ id: 'scope-1' }))
    },
    botInstance: {
      findFirst: vi.fn(async () => input.boundOwner)
    },
    waIdentity: {
      findFirst: vi.fn(async () => input.activeSubownerIdentity)
    }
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
    mentionedWids: [],
    context: 'private'
  };
}
