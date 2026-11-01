import { describe, expect, it, vi } from 'vitest';
import { parseAppConfigInput } from '../src/platform/config/runtimeConfig';
import { PiwigoGalleryCallbackAuthenticationError } from '../src/platform/integrations/piwigoGalleryCallback/tokenVerifier';
import type {
  TopomareProviderSignInNoticeClaim,
  TopomareProviderSignInNoticeClaimInput,
  TopomareProviderSignInNoticeReceiptStore
} from '../src/platform/integrations/topomareProviderSignInNotice/receiptStore';
import {
  TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH,
  TopomareProviderSignInNoticeService,
  renderTopomareProviderSignInNotice
} from '../src/platform/integrations/topomareProviderSignInNotice/service';
import { createServer } from '../src/runtime/accountRuntime/httpServer';

const ISSUER = 'https://auth.topomare.de/realms/topomare';
const CLIENT_ID = 'topomare-registration-provisioner';
const KEY = '7f0c3b9e-2a41-4d6b-9e0a-1c2d3e4f5a6b';
const NUMBER = '+351910000001';
const CHAT = 'contact@lid';

describe('Topomare provider sign-in notice service', () => {
  it('sends exactly one fixed bilingual DM and records the receipt', async () => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(body(), KEY, principal())).resolves.toEqual({ outcome: 'sent' });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
    const [chatId, text, options] = fixture.sendText.mock.calls[0]!;
    expect(chatId).toBe(CHAT);
    expect(text).toBe(
      'Rockingest: a sua conta Claude “diogo@example.org” precisa de voltar a iniciar sessão. '
      + 'Abra https://rockingest.topomare.de/?view=settings e escolha Iniciar sessão.\n\n'
      + 'Rockingest: your Claude account “diogo@example.org” needs signing in again. '
      + 'Open https://rockingest.topomare.de/?view=settings and choose Sign in.'
    );
    expect(options).toMatchObject({
      idempotencyKey: `topomare-provider-sign-in:v1:${KEY}`,
      requiredProviderId: 'whatsmeow',
      requiredRemoteChatId: CHAT,
      waitForServerAck: true
    });
    expect(fixture.store.rows.get(KEY)).toMatchObject({ state: 'SENT', providerMessageId: 'msg-1' });
  });

  it('omits the quoted account label when the account name is empty', () => {
    expect(renderTopomareProviderSignInNotice({ providerName: 'OpenAI', accountName: '' })).toContain(
      'a sua conta OpenAI precisa'
    );
    expect(renderTopomareProviderSignInNotice({ providerName: 'OpenAI', accountName: '' })).toContain(
      'your OpenAI account needs'
    );
  });

  it.each([
    ['unknown field', { ...body(), extra: 1 }],
    ['unknown recipient field', { ...body(), recipient: { ...body().recipient, name: 'x' } }],
    ['wrong purpose', { ...body(), purpose: 'login' }],
    ['wrong app', { ...body(), app: 'rockdb' }],
    ['wrong schema', { ...body(), schemaVersion: 2 }],
    ['non-uuid key', { ...body(), idempotencyKey: 'not-a-uuid' }],
    ['bad number', { ...body(), recipient: { wabpIdentityId: null, whatsappNumber: '351910000001' } }],
    ['provider too long', { ...body(), providerName: 'A'.repeat(41) }],
    ['provider punctuation', { ...body(), providerName: 'Claude!' }],
    ['provider empty', { ...body(), providerName: '' }],
    ['account newline', { ...body(), accountName: 'line\nbreak' }],
    ['account url', { ...body(), accountName: 'see https://evil.example' }],
    ['account bare domain', { ...body(), accountName: 'evil.example' }],
    ['account path', { ...body(), accountName: 'a/b' }],
    ['account too long', { ...body(), accountName: 'a'.repeat(61) }]
  ])('rejects %s with 400 before any receipt or send', async (_name, request) => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(request, (request as { idempotencyKey?: string }).idempotencyKey ?? KEY,
      principal())).rejects.toMatchObject({ statusCode: 400, outcome: 'invalid' });
    expect(fixture.claim).not.toHaveBeenCalled();
    expect(fixture.sendText).not.toHaveBeenCalled();
  });

  it('requires the Idempotency-Key header to equal the body key', async () => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(body(), '00000000-0000-4000-8000-000000000000', principal()))
      .rejects.toMatchObject({ statusCode: 400 });
    await expect(fixture.service.process(body(), undefined, principal())).rejects.toMatchObject({ statusCode: 400 });
    expect(fixture.sendText).not.toHaveBeenCalled();
  });

  it('rejects any principal other than the registration provisioner', async () => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(body(), KEY, { ...principal(), clientId: 'other-client' }))
      .rejects.toMatchObject({ statusCode: 403 });
    await expect(fixture.service.process(body(), KEY, { ...principal(), issuer: 'https://evil.example/realms/x' }))
      .rejects.toMatchObject({ statusCode: 403 });
    expect(fixture.sendText).not.toHaveBeenCalled();
  });

  it('replays a stored outcome without sending again and rejects divergent reuse', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(body(), KEY, principal());
    await expect(fixture.service.process(body(), KEY, principal())).resolves.toEqual({ outcome: 'sent' });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
    await expect(fixture.service.process({ ...body(), providerName: 'OpenAI' }, KEY, principal()))
      .rejects.toMatchObject({ statusCode: 409, outcome: 'conflict' });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
  });

  it('rate-limits a recipient to six notices per window without sending', async () => {
    const fixture = serviceFixture();
    for (let index = 0; index < 6; index += 1) {
      const key = uuid(index);
      await expect(fixture.service.process({ ...body(), idempotencyKey: key }, key, principal()))
        .resolves.toEqual({ outcome: 'sent' });
    }
    const key = uuid(6);
    await expect(fixture.service.process({ ...body(), idempotencyKey: key }, key, principal()))
      .rejects.toMatchObject({ statusCode: 429, outcome: 'rate_limited' });
    expect(fixture.sendText).toHaveBeenCalledTimes(6);
    expect(fixture.claim.mock.calls[6]![0]).toMatchObject({ recipientLimit: 6, rateWindowMs: 86_400_000 });
    // Another recipient is not affected.
    fixture.resolveNumber.mockResolvedValueOnce({ identityId: 'identity-2', phoneNumber: '351910000002', deliveryChatId: CHAT });
    const other = uuid(7);
    await expect(fixture.service.process({
      ...body(), idempotencyKey: other, recipient: { wabpIdentityId: null, whatsappNumber: '+351910000002' }
    }, other, principal())).resolves.toEqual({ outcome: 'sent' });
  });

  it('returns 503 failed on a transient send failure and lets a retry send', async () => {
    const fixture = serviceFixture();
    fixture.sendText.mockRejectedValueOnce(new Error('socket closed'));
    await expect(fixture.service.process(body(), KEY, principal()))
      .rejects.toMatchObject({ statusCode: 503, outcome: 'failed' });
    expect(fixture.store.rows.has(KEY)).toBe(false);
    await expect(fixture.service.process(body(), KEY, principal())).resolves.toEqual({ outcome: 'sent' });
    expect(fixture.sendText).toHaveBeenCalledTimes(2);
    expect(fixture.sendText.mock.calls[0]![2]!.idempotencyKey).toBe(fixture.sendText.mock.calls[1]![2]!.idempotencyKey);
  });

  it('treats an unacknowledged provider receipt and an unready transport as transient', async () => {
    const fixture = serviceFixture();
    fixture.sendText.mockResolvedValueOnce({ messageId: 'msg-1', remoteChatId: CHAT, ack: 0 });
    await expect(fixture.service.process(body(), KEY, principal())).rejects.toMatchObject({ statusCode: 503 });
    fixture.transportReady.mockResolvedValueOnce(false);
    await expect(fixture.service.process(body(), KEY, principal())).rejects.toMatchObject({ statusCode: 503 });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
    expect(fixture.store.rows.size).toBe(0);
  });

  it('refuses unknown contacts and identity mismatches without sending', async () => {
    const fixture = serviceFixture();
    fixture.isKnownContact.mockResolvedValueOnce(false);
    await expect(fixture.service.process(body(), KEY, principal()))
      .rejects.toMatchObject({ statusCode: 409, outcome: 'recipient_unavailable' });
    fixture.resolveNumber.mockResolvedValueOnce({ identityId: 'someone-else', phoneNumber: '351910000001', deliveryChatId: CHAT });
    await expect(fixture.service.process(body(), KEY, principal())).rejects.toMatchObject({ statusCode: 409 });
    fixture.resolveNumber.mockRejectedValueOnce(new Error('unknown'));
    await expect(fixture.service.process(body(), KEY, principal())).rejects.toMatchObject({ statusCode: 409 });
    expect(fixture.sendText).not.toHaveBeenCalled();
    expect(fixture.store.rows.size).toBe(0);
  });
});

describe('account-runtime provider sign-in notice route', () => {
  it('authenticates before parsing and maps failures to outcome bodies', async () => {
    const fixture = serviceFixture({ authenticated: false });
    const server = noticeServer(fixture.service);
    const response = await server.inject({
      method: 'POST', url: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH,
      headers: { 'content-type': 'application/json', 'idempotency-key': KEY }, payload: '{broken'
    });
    await server.close();
    expect(response.statusCode).toBe(401);
    expect(response.json()).toEqual({ outcome: 'unauthorized' });
    expect(response.headers['cache-control']).toBe('no-store');
  });

  it('returns 200 sent, 400 invalid and 429 rate_limited with exact bodies', async () => {
    const fixture = serviceFixture();
    const server = noticeServer(fixture.service);
    const post = (payload: unknown, key: string | null = KEY) => server.inject({
      method: 'POST', url: TOPOMARE_PROVIDER_SIGN_IN_NOTICE_PATH,
      headers: {
        authorization: 'Bearer service-token', 'content-type': 'application/json',
        ...(key ? { 'idempotency-key': key } : {})
      },
      payload: payload as Record<string, unknown>
    });
    const sent = await post(body());
    expect(sent.statusCode).toBe(200);
    expect(sent.json()).toEqual({ outcome: 'sent' });
    const missingKey = await post(body(), null);
    expect(missingKey.statusCode).toBe(400);
    expect(missingKey.json()).toEqual({ outcome: 'invalid' });
    const unknownField = await post({ ...body(), text: 'free text' });
    expect(unknownField.statusCode).toBe(400);
    for (let index = 1; index < 6; index += 1) {
      const key = uuid(index);
      expect((await post({ ...body(), idempotencyKey: key }, key)).statusCode).toBe(200);
    }
    const limited = await post({ ...body(), idempotencyKey: uuid(9) }, uuid(9));
    expect(limited.statusCode).toBe(429);
    expect(limited.json()).toEqual({ outcome: 'rate_limited' });
    fixture.sendText.mockRejectedValueOnce(new Error('offline'));
    fixture.store.rows.clear();
    const failed = await post({ ...body(), idempotencyKey: uuid(10) }, uuid(10));
    expect(failed.statusCode).toBe(503);
    expect(failed.json()).toEqual({ outcome: 'failed' });
    await server.close();
    expect(fixture.sendText).toHaveBeenCalledTimes(7);
  });
});

function body() {
  return {
    schemaVersion: 1,
    purpose: 'provider_sign_in_required',
    app: 'rockingest',
    idempotencyKey: KEY,
    recipient: { wabpIdentityId: 'identity-1', whatsappNumber: NUMBER },
    providerName: 'Claude',
    accountName: 'diogo@example.org'
  };
}

function uuid(index: number): string {
  return `00000000-0000-4000-8000-${index.toString().padStart(12, '0')}`;
}

function principal() {
  return { issuer: ISSUER, audience: 'topomare-api', clientId: CLIENT_ID, subject: 'service-account', tokenId: 'token-1' };
}

class MemoryReceiptStore implements TopomareProviderSignInNoticeReceiptStore {
  readonly rows = new Map<string, {
    requestSha256: string; recipientSha256: string; state: 'PROCESSING' | 'SENT';
    claimToken?: string | undefined; providerMessageId?: string | undefined; createdAt: number;
  }>();
  private nextToken = 0;

  async claim(input: TopomareProviderSignInNoticeClaimInput): Promise<TopomareProviderSignInNoticeClaim> {
    const existing = this.rows.get(input.idempotencyKey);
    if (existing) {
      if (existing.requestSha256 !== input.requestSha256) return { status: 'CONFLICT' };
      return existing.state === 'SENT' ? { status: 'SENT' } : { status: 'IN_PROGRESS' };
    }
    const recent = [...this.rows.values()].filter((row) => row.recipientSha256 === input.recipientSha256
      && row.createdAt > Date.now() - input.rateWindowMs).length;
    if (recent >= input.recipientLimit) return { status: 'RATE_LIMITED' };
    const claimToken = `claim-${this.nextToken += 1}`;
    this.rows.set(input.idempotencyKey, {
      requestSha256: input.requestSha256, recipientSha256: input.recipientSha256,
      state: 'PROCESSING', claimToken, createdAt: Date.now()
    });
    return { status: 'CLAIMED', claimToken };
  }

  async complete(input: { idempotencyKey: string; claimToken: string; providerMessageId: string }): Promise<void> {
    const row = this.rows.get(input.idempotencyKey);
    if (!row || row.claimToken !== input.claimToken) throw new Error('lost claim');
    Object.assign(row, { state: 'SENT', claimToken: undefined, providerMessageId: input.providerMessageId });
  }

  async release(input: { idempotencyKey: string; claimToken: string }): Promise<void> {
    if (this.rows.get(input.idempotencyKey)?.claimToken === input.claimToken) this.rows.delete(input.idempotencyKey);
  }
}

function serviceFixture(options: { authenticated?: boolean } = {}) {
  const store = new MemoryReceiptStore();
  const claim = vi.spyOn(store, 'claim');
  let sent = 0;
  const sendText = vi.fn(async (_chatId: string, _text: string, _options?: { idempotencyKey?: string }) =>
    ({ messageId: `msg-${sent += 1}`, remoteChatId: CHAT, ack: 1 }));
  const isKnownContact = vi.fn(async () => true);
  const transportReady = vi.fn(async () => true);
  const resolveNumber = vi.fn(async (_number: string): Promise<{
    identityId: string; phoneNumber: string; deliveryChatId: string;
  }> => ({ identityId: 'identity-1', phoneNumber: '351910000001', deliveryChatId: CHAT }));
  const service = new TopomareProviderSignInNoticeService({
    config: { issuer: ISSUER, audience: 'topomare-api', clientId: CLIENT_ID, providerNamespace: 'wabp-production' },
    tokenVerifier: {
      authenticateAuthorizationHeader: async (header) => {
        if (options.authenticated === false || header !== 'Bearer service-token') {
          throw new PiwigoGalleryCallbackAuthenticationError();
        }
        return principal();
      }
    },
    receipts: store,
    resolveNumber: resolveNumber as never,
    transport: { isKnownContact, sendText },
    transportReady
  });
  return { service, store, claim, sendText, isKnownContact, transportReady, resolveNumber };
}

function noticeServer(service: TopomareProviderSignInNoticeService) {
  return createServer({
    config: parseAppConfigInput({
      NODE_ENV: 'test',
      DATABASE_URL: 'postgresql://user:pass@localhost:5432/test',
      REDIS_URL: 'redis://localhost:6379',
      WHATSAPP_SESSION_ID: 'test-session',
      RUNTIME_BINDING_ID: 'test-runtime',
      WHATSAPP_ACCOUNT_ID: 'test-account',
      SECRET_ENCRYPTION_KEY: 'test-secret-key-material',
      LOG_LEVEL: 'silent'
    }),
    topomareProviderSignInNotice: service
  });
}
