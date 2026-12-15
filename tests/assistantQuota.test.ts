import { afterEach, describe, expect, it, vi } from 'vitest';
import { PrismaAssistantQuotaStore } from '../src/platform/nlAssistant';

describe('PrismaAssistantQuotaStore', () => {
  afterEach(() => {
    vi.unstubAllEnvs();
  });

  it('records quota usage by runtime binding, keeping the binding under this bot\'s own account', async () => {
    vi.stubEnv('WHATSAPP_SESSION_ID', 'session-1');
    const identity = {
      id: 'identity-1',
      wid: 'actor@c.us',
      displayName: null,
      firstSeenAt: new Date('2026-07-07T00:00:00Z'),
      lastSeenAt: new Date('2026-07-07T00:00:00Z')
    };
    const querySql: string[] = [];
    const db = {
      // The profile the scope names belongs to another bot's account: it must not move this bot's binding (12-14).
      botProfile: {
        findUnique: vi.fn(async () => ({ whatsAppAccountId: 'other-bot-account' }))
      },
      whatsAppSession: {
        upsert: vi.fn(async () => ({}))
      },
      whatsAppAccount: {
        upsert: vi.fn(async () => ({}))
      },
      runtimeBinding: {
        upsert: vi.fn(async () => ({}))
      },
      waIdentity: {
        findFirst: vi.fn(async () => identity),
        update: vi.fn(async () => identity)
      },
      waIdentityAlias: {
        findFirst: vi.fn(async () => null),
        upsert: vi.fn(async () => ({}))
      },
      $transaction: vi.fn(async (callback: (tx: unknown) => Promise<unknown>) => callback(db)),
      $queryRaw: vi.fn(async (strings: TemplateStringsArray) => {
        querySql.push(strings.join('?'));
        return [{ requestCount: 1 }];
      })
    };
    const store = new PrismaAssistantQuotaStore(db as never, 'own-account', 'runtime-1');

    await expect(store.reserve({
      actorIdentityId: 'identity-1',
      scopeId: 'scope-1',
      quotaKey: 'official.nl-assistant',
      provider: 'openai',
      now: new Date('2026-07-07T00:00:00Z'),
      quota: {
        enabled: true,
        mode: 'enforce',
        accountDailyLimit: 20,
        accountMonthlyLimit: 500,
        scopeDailyLimit: 200
      }
    })).resolves.toMatchObject({ kind: 'allowed' });

    expect(db.runtimeBinding.upsert).toHaveBeenCalledWith(expect.objectContaining({
      where: { id: 'runtime-1' },
      create: expect.objectContaining({ id: 'runtime-1', whatsAppAccountId: 'own-account' }),
      update: expect.objectContaining({ whatsAppAccountId: 'own-account' })
    }));
    expect(db.whatsAppSession.upsert).not.toHaveBeenCalledWith(expect.objectContaining({
      update: expect.objectContaining({ whatsAppAccountId: 'other-bot-account' }) }));
    expect(db.botProfile.findUnique).not.toHaveBeenCalled();
    expect(querySql).not.toHaveLength(0);
    expect(querySql.every((sql) => sql.includes('"runtimeBindingId"'))).toBe(true);
    expect(querySql.some((sql) => sql.includes('"whatsAppAccountId"'))).toBe(false);
  });
});
