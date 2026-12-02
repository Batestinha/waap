import { createHash } from 'node:crypto';
import { topomareDeploymentIntegration } from '../src/platform/integrations/topomareDeployment/http';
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
  renderTopomareAiAgentUnavailableNotice,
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

describe('Topomare AI-agent-unavailable notice purpose', () => {
  it('sends the fixed bilingual text for the task and audits only hash, purpose and task', async () => {
    const audit = vi.fn(async () => undefined);
    const fixture = serviceFixture({ audit });
    await expect(fixture.service.process(aiBody(), KEY, principal())).resolves.toEqual({ outcome: 'sent' });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
    const [chatId, text, options] = fixture.sendText.mock.calls[0]!;
    expect(chatId).toBe(CHAT);
    expect(text).toBe(
      'Rockingest: nenhuma conta de IA configurada consegue fazer revisão da fonte neste momento. '
      + 'O trabalho continua, mas termina sem verificação por IA e os factos ficam marcados como incertos. '
      + 'Abra https://rockingest.topomare.de/?view=settings para iniciar sessão numa conta ou escolher outro modelo.\n\n'
      + 'Rockingest: no configured AI account can do source review right now. '
      + 'Work continues, but finishes without AI verification and its facts are marked uncertain. '
      + 'Open https://rockingest.topomare.de/?view=settings to sign in to an account or choose another model.'
    );
    expect(options).toMatchObject({
      idempotencyKey: `topomare-ai-agent-unavailable:v1:${KEY}`,
      requiredProviderId: 'whatsmeow',
      requiredRemoteChatId: CHAT,
      waitForServerAck: true
    });
    expect(fixture.store.rows.get(KEY)).toMatchObject({ state: 'SENT', providerMessageId: 'msg-1' });
    const recorded = (audit.mock.calls[0] as unknown as [{ targetJson: Record<string, unknown> }])[0];
    expect(recorded.targetJson).toEqual({
      purpose: 'ai_agent_unavailable', task: 'runtime_review', app: 'rockingest',
      recipientSha256: expect.stringMatching(/^[0-9a-f]{64}$/u)
    });
    expect(JSON.stringify(audit.mock.calls)).not.toContain(NUMBER);
  });

  it.each([
    ['topo_extraction', 'extração de topo', 'topo extraction'],
    ['topo_verification', 'verificação de topo', 'topo verification'],
    ['runtime_review', 'revisão da fonte', 'source review'],
    ['candidate_review', 'revisão de candidatos', 'candidate review'],
    ['fact_correction', 'correção de factos', 'fact correction'],
    ['parser_repair', 'reparação do extrator', 'parser repair'],
    ['targeted_repair', 'reparação dirigida', 'targeted repair']
  ] as const)('renders the fixed labels for %s', (task, pt, en) => {
    const text = renderTopomareAiAgentUnavailableNotice({ task });
    expect(text).toContain(`consegue fazer ${pt} neste momento.`);
    expect(text).toContain(`can do ${en} right now.`);
  });

  it.each([
    ['unknown task', { ...aiBody(), task: 'free_text' }],
    ['missing task', (({ task: _task, ...rest }) => rest)(aiBody())],
    ['extra field', { ...aiBody(), extra: 1 }],
    ['sign-in field on the new purpose', { ...aiBody(), providerName: 'Claude' }],
    ['task on the sign-in purpose', { ...body(), task: 'runtime_review' }],
    ['unknown recipient field', { ...aiBody(), recipient: { ...aiBody().recipient, name: 'x' } }],
    ['wrong app', { ...aiBody(), app: 'rockdb' }]
  ])('rejects %s with 400 before any receipt or send', async (_name, request) => {
    const fixture = serviceFixture();
    await expect(fixture.service.process(request, KEY, principal()))
      .rejects.toMatchObject({ statusCode: 400, outcome: 'invalid' });
    expect(fixture.claim).not.toHaveBeenCalled();
    expect(fixture.sendText).not.toHaveBeenCalled();
  });

  it('replays without sending again and conflicts on a different task', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(aiBody(), KEY, principal());
    await expect(fixture.service.process(aiBody(), KEY, principal())).resolves.toEqual({ outcome: 'sent' });
    await expect(fixture.service.process({ ...aiBody(), task: 'parser_repair' }, KEY, principal()))
      .rejects.toMatchObject({ statusCode: 409, outcome: 'conflict' });
    expect(fixture.sendText).toHaveBeenCalledTimes(1);
  });

  it('conflicts when the same key carries the other purpose, in either order', async () => {
    const first = serviceFixture();
    await first.service.process(body(), KEY, principal());
    await expect(first.service.process(aiBody(), KEY, principal()))
      .rejects.toMatchObject({ statusCode: 409, outcome: 'conflict' });
    expect(first.sendText).toHaveBeenCalledTimes(1);
    const second = serviceFixture();
    await second.service.process(aiBody(), KEY, principal());
    await expect(second.service.process(body(), KEY, principal()))
      .rejects.toMatchObject({ statusCode: 409, outcome: 'conflict' });
    expect(second.sendText).toHaveBeenCalledTimes(1);
  });

  it('shares the six-per-window recipient limit across purposes', async () => {
    const fixture = serviceFixture();
    for (let index = 0; index < 6; index += 1) {
      const key = uuid(index);
      const request = index % 2 === 0 ? { ...body(), idempotencyKey: key } : { ...aiBody(), idempotencyKey: key };
      await expect(fixture.service.process(request, key, principal())).resolves.toEqual({ outcome: 'sent' });
    }
    for (const request of [{ ...aiBody(), idempotencyKey: uuid(6) }, { ...body(), idempotencyKey: uuid(7) }]) {
      await expect(fixture.service.process(request, request.idempotencyKey, principal()))
        .rejects.toMatchObject({ statusCode: 429, outcome: 'rate_limited' });
    }
    expect(fixture.sendText).toHaveBeenCalledTimes(6);
    expect(new Set(fixture.claim.mock.calls.map(([input]) => input.recipientSha256)).size).toBe(1);
  });

  it('keeps the sign-in purpose request hash unchanged', async () => {
    const fixture = serviceFixture();
    await fixture.service.process(body(), KEY, principal());
    expect(fixture.claim.mock.calls[0]![0].requestSha256).toBe(createHash('sha256').update(JSON.stringify([
      1, 'provider_sign_in_required', 'rockingest', KEY, 'identity-1', NUMBER, 'Claude', 'diogo@example.org'
    ]), 'utf8').digest('hex'));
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

function aiBody() {
  return {
    schemaVersion: 1,
    purpose: 'ai_agent_unavailable',
    app: 'rockingest',
    idempotencyKey: KEY,
    recipient: { wabpIdentityId: 'identity-1', whatsappNumber: NUMBER },
    task: 'runtime_review'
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

function serviceFixture(options: { authenticated?: boolean; audit?: (() => Promise<undefined>) | undefined } = {}) {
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
    transportReady,
    ...(options.audit ? { audit: { record: options.audit } as never } : {})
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
    deploymentIntegrations: [topomareDeploymentIntegration({ topomareProviderSignInNotice: service })]
  });
}
