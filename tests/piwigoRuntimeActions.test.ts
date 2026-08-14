import { createHash } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { FlowSessionStatus, PollSelectionRule } from '@prisma/client';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type {
  FlowIdentityStartInput,
  FlowPromptLock,
  FlowPromptLockHandler,
  FlowPromptLockHandlerOptions,
  FlowSessionSnapshot
} from '../src/adminBot/flows/flowEngine';
import { logger } from '../src/platform/logging/logger';
import {
  createPluginDatabaseRegistry,
  migratePluginDatabases,
  type PluginDatabaseRegistry
} from '../src/platform/pluginRuntime/runtime/pluginDatabase';
import { MemoryPluginDataStore } from './platform/plugins/official/testUtils';
import { MemoryPluginEphemeralStore } from '../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import { PluginExternalActionRegistry } from '../src/platform/pluginRuntime/runtime/pluginExternalActionRegistry';
import type { PluginExternalActionRegistrationContext } from '../src/platform/pluginRuntime/types';
import type { IdentityAddressResolution } from '../src/platform/identity/identityAddressService';
import {
  createPiwigoGalleryExternalActions,
  type PiwigoGalleryRateLimitPolicy
} from '../src/plugins/official/piwigo-gallery/externalActions';
import {
  galleryLinkDecisionPurpose,
  PIWIGO_GALLERY_LINK_FLOW_TYPE
} from '../src/plugins/official/piwigo-gallery/flow';
import {
  PIWIGO_GALLERY_EXTERNAL_ACTIONS,
  PIWIGO_GALLERY_PLUGIN_ID,
  piwigoGalleryDatabases,
  piwigoGalleryManifest
} from '../src/plugins/official/piwigo-gallery/manifest';
import { piwigoGalleryMessages } from '../src/plugins/official/piwigo-gallery/messages';
import {
  galleryDatabase,
  getAlbumAnnouncement,
  getAlbumAnnouncementByDedupeKey,
  getLinkRequestForIdentity,
  getRegistrationOtp,
  saveAlbumAnnouncement
} from '../src/plugins/official/piwigo-gallery/store';
import { MockTransportAdapter } from './support/transportTypes';
import { identityAddressResolution } from './identityAddressTestDouble';

const roots: string[] = [];
const databaseRegistries: PluginDatabaseRegistry[] = [];

afterEach(async () => {
  vi.useRealTimers();
  for (const registry of databaseRegistries.splice(0)) registry.closeAll();
  for (const root of roots.splice(0)) await rm(root, { recursive: true, force: true });
});

describe('Piwigo plugin external actions', () => {
  it('registers exactly the six declared Piwigo callbacks', async () => {
    const harness = await createHarness();
    expect(harness.registrations.map((registration) => registration.actionId).sort()).toEqual(
      Object.values(PIWIGO_GALLERY_EXTERNAL_ACTIONS).sort()
    );
    expect(piwigoGalleryManifest.externalActions?.map((action) => action.actionId).sort()).toEqual(
      Object.values(PIWIGO_GALLERY_EXTERNAL_ACTIONS).sort()
    );
  });

  it('sends scoped, localized Piwigo auth codes through the registered action', async () => {
    const translatorForIdentity = vi.fn(async (_identityId: string, scopeId?: string | undefined) => (
      key: string,
      params: Record<string, unknown> = {}
    ) => {
      if (key === 'official.piwigo-gallery.authCode.header') return `Codigo ${params.code}`;
      if (key === 'official.piwigo-gallery.authCode.loginOtp') return `Entrar ${scopeId}`;
      if (key === 'official.piwigo-gallery.authCode.expires') return `Expira ${params.minutes}`;
      if (key === 'official.piwigo-gallery.authCode.ignore') return 'Ignora';
      return key;
    });
    const harness = await createHarness({ translatorForIdentity });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend, {
      whatsappJid: '351910000000@C.US',
      purpose: 'login_otp',
      code: '123456',
      username: 'Ana',
      expiresInMinutes: 7,
      scopeId: 'scope-1'
    })).resolves.toEqual({
      sent: true,
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp'
    });

    expect(translatorForIdentity).toHaveBeenCalledWith('identity:351910000000@c.us', 'scope-1');
    const payload = harness.transport.sentMessages[0]?.payload as {
      text: string;
      options?: { idempotencyKey?: string | undefined } | undefined;
    };
    expect(payload.text).toContain('Codigo 123456');
    expect(payload.text).toContain('Entrar scope-1');
    expect(payload.text).toContain('Expira 7');
    expect(payload.options?.idempotencyKey).toMatch(/^piwigo-gallery:auth-code:[a-f0-9]{64}$/);
  });

  it('validates auth-code payloads and scope enablement before sending', async () => {
    const harness = await createHarness({ enabledScopes: ['scope-current'] });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend, {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: 'abc123',
      scopeId: 'scope-current'
    })).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend, {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp',
      code: '123456',
      scopeId: 'scope-stale'
    })).rejects.toMatchObject({ statusCode: 403 });
    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('does not recount an idempotent auth-code retry and rate limits fresh codes', async () => {
    const harness = await createHarness({
      authCodeRateLimits: { windowSeconds: 600, perWid: 1, perAccount: 10, perIp: 10 }
    });
    const first = {
      whatsappJid: '351910000000@c.us',
      purpose: 'login_otp' as const,
      code: '123456',
      scopeId: 'scope-1',
      ip: '203.0.113.30'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend, first);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend,
      first
    )).resolves.toMatchObject({ sent: true });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.authCodeSend,
      { ...first, code: '654321' }
    )).rejects.toMatchObject({ statusCode: 429 });

    const payloads = harness.transport.sentMessages.map((message) => message.payload as {
      text: string;
      options?: { idempotencyKey?: string | undefined } | undefined;
    });
    expect(payloads).toHaveLength(2);
    expect(payloads[1]?.text).toBe(payloads[0]?.text);
    expect(payloads[1]?.options?.idempotencyKey).toBe(payloads[0]?.options?.idempotencyKey);
  });

  it('persists, verifies, and consumes registration OTPs in the gallery SQLite database', async () => {
    const harness = await createHarness();
    const requestId = 'registration-request-0001';
    const started = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { requestId, phone: '351910000000', displayName: 'Diogo', requestIp: '203.0.113.10' }
    ) as { requestId: string; expiresInMinutes: number };
    expect(started.requestId).toBe(requestId);
    expect(started.expiresInMinutes).toBe(10);
    expect(getRegistrationOtp(harness.database, started.requestId)).toMatchObject({
      identityId: 'identity:351910000000@c.us',
      whatsappJid: '351910000000@c.us',
      displayName: 'Diogo',
      attempts: 0
    });
    const text = (harness.transport.sentMessages[0]?.payload as { text: string }).text;
    const otp = text.match(/Piwigo code: (\d{6})/)?.[1];
    expect(otp).toMatch(/^\d{6}$/);
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      options: { idempotencyKey: `piwigo-gallery:registration-otp:${started.requestId}` }
    });

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpVerify,
      { requestId: started.requestId, otp }
    )).resolves.toEqual({ whatsappJid: '351910000000@c.us', displayName: 'Diogo' });
    expect(getRegistrationOtp(harness.database, started.requestId)).toMatchObject({ status: 'consumed' });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpVerify,
      { requestId: started.requestId, otp }
    )).rejects.toMatchObject({ statusCode: 409 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { requestId, phone: '351910000000', displayName: 'Diogo' }
    )).rejects.toMatchObject({ statusCode: 409 });
  });

  it('reuses the exact registration OTP and provider key after an ambiguous send failure', async () => {
    const sendText = vi.fn()
      .mockRejectedValueOnce(new Error('transport response lost'))
      .mockResolvedValue(undefined);
    const harness = await createHarness({ messaging: { sendText } });
    const input = {
      requestId: 'registration-request-ambiguous-0001',
      phone: '351910000000',
      displayName: 'Diogo',
      requestIp: '203.0.113.11'
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      input
    )).rejects.toThrow('transport response lost');
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      input
    )).resolves.toEqual({ requestId: input.requestId, expiresInMinutes: 10 });

    expect(sendText).toHaveBeenCalledTimes(2);
    expect(sendText.mock.calls[1]?.[1]).toBe(sendText.mock.calls[0]?.[1]);
    expect(sendText.mock.calls[0]?.[2]).toEqual({
      idempotencyKey: `piwigo-gallery:registration-otp:${input.requestId}`
    });
    expect(sendText.mock.calls[1]?.[2]).toEqual(sendText.mock.calls[0]?.[2]);
    expect(getRegistrationOtp(harness.database, input.requestId)).toMatchObject({ status: 'active' });
  });

  it('rejects conflicting and locked registration request replays', async () => {
    const harness = await createHarness({
      contacts: [
        { wid: '351910000000@c.us', displayName: 'Diogo' },
        { wid: '351920000000@c.us', displayName: 'Ana' }
      ]
    });
    const input = {
      requestId: 'registration-request-conflict-0001',
      phone: '351910000000',
      displayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart, input);

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { ...input, displayName: 'Someone Else' }
    )).rejects.toMatchObject({ statusCode: 409 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { ...input, phone: '351920000000' }
    )).rejects.toMatchObject({ statusCode: 409 });

    for (let attempt = 0; attempt < 5; attempt += 1) {
      await expect(harness.actions.execute(
        PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpVerify,
        { requestId: input.requestId, otp: '000000' }
      )).rejects.toMatchObject({ statusCode: 401 });
    }
    expect(getRegistrationOtp(harness.database, input.requestId)).toMatchObject({ status: 'locked' });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      input
    )).rejects.toMatchObject({ statusCode: 423 });
  });

  it('requires a bounded caller registration requestId', async () => {
    const harness = await createHarness();
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { phone: '351910000000', displayName: 'Diogo' }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { requestId: 'short', phone: '351910000000', displayName: 'Diogo' }
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.transport.sentMessages).toHaveLength(0);
  });

  it('collapses concurrent registration starts onto one OTP identity', async () => {
    const harness = await createHarness();
    const input = {
      requestId: 'registration-request-concurrent-0001',
      phone: '351910000000',
      displayName: 'Diogo',
      requestIp: '203.0.113.12'
    };
    await expect(Promise.all([
      harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart, input),
      harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart, input)
    ])).resolves.toEqual([
      { requestId: input.requestId, expiresInMinutes: 10 },
      { requestId: input.requestId, expiresInMinutes: 10 }
    ]);
    const messages = harness.transport.sentMessages.map((message) => message.payload as {
      text: string;
      options?: { idempotencyKey?: string | undefined } | undefined;
    });
    expect(messages).toHaveLength(2);
    expect(messages[1]?.text).toBe(messages[0]?.text);
    expect(messages[1]?.options?.idempotencyKey).toBe(messages[0]?.options?.idempotencyKey);
  });

  it.each([
    {
      name: 'WhatsApp identity',
      policy: { perWid: 1, perAccount: 10, perIp: 10 },
      first: { phone: '351910000000', requestIp: '203.0.113.20' },
      second: { phone: '351910000000', requestIp: '203.0.113.21' }
    },
    {
      name: 'account',
      policy: { perWid: 10, perAccount: 1, perIp: 10 },
      first: { phone: '351910000000', requestIp: '203.0.113.22' },
      second: { phone: '351920000000', requestIp: '203.0.113.23' }
    },
    {
      name: 'hashed IP',
      policy: { perWid: 10, perAccount: 10, perIp: 1 },
      first: { phone: '351910000000', requestIp: '203.0.113.24' },
      second: { phone: '351920000000', requestIp: '203.0.113.24' }
    }
  ])('rate limits registration starts per $name without recounting an idempotent retry', async ({ policy, first, second }) => {
    const harness = await createHarness({
      registrationOtpRateLimits: { windowSeconds: 600, ...policy },
      contacts: [
        { wid: '351910000000@c.us', displayName: 'Diogo' },
        { wid: '351920000000@c.us', displayName: 'Ana' }
      ]
    });
    const firstInput = {
      requestId: 'registration-rate-request-0001',
      displayName: 'First',
      ...first
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart, firstInput);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      firstInput
    )).resolves.toMatchObject({ requestId: firstInput.requestId });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart,
      { requestId: 'registration-rate-request-0002', displayName: 'Second', ...second }
    )).rejects.toMatchObject({ statusCode: 429 });
  });

  it('bounds link request identifiers before creating a durable flow', async () => {
    const harness = await createHarness();
    const base = {
      phone: '351910000000',
      username: 'Diogo'
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart,
      { ...base, requestId: 'r'.repeat(161), requestToken: 'token' }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart,
      { ...base, requestId: 'request-bounded', requestToken: 't'.repeat(513) }
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.startFlowForIdentity).not.toHaveBeenCalled();
  });

  it('stores account-level link requests in the FlowEngine session and reports exact physical scope choices', async () => {
    const harness = await createHarness({
      eligibleScopes: [
        eligibleScope('scope-1', 'group-a@g.us', 'Topo & Maré', 'community-a@g.us'),
        eligibleScope('scope-2', 'group-b@g.us', 'Cordas', 'community-b@g.us')
      ]
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      requestId: 'request-1',
      requestToken: 'link-token',
      phone: '351910000000',
      username: 'Diogo',
      siteLabel: 'topomare.de',
      expiresInMinutes: 15
    })).resolves.toMatchObject({
      requestId: 'request-1',
      whatsappJid: '351910000000@c.us',
      expiresInMinutes: 15,
      eligibleScopeCount: 2
    });
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
    expect(harness.startFlowForIdentity).toHaveBeenCalledOnce();
    expect(harness.startFlowForIdentity).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity:351910000000@c.us',
      externalIdempotencyKey: galleryLinkStartKey(
        'identity:351910000000@c.us',
        'request-1'
      ),
      origin: { chatId: '351910000000@c.us', context: 'private' },
      definition: expect.objectContaining({
        flowType: PIWIGO_GALLERY_LINK_FLOW_TYPE
      })
    }));
    const flowStart = harness.startFlowForIdentity.mock.calls[0]?.[0] as {
      definition: { initialStepId: string; steps: Record<string, {
        optionsForState?: (state: { currentStepId: string; history: string[]; data: Record<string, unknown> }) => Array<{ label: string; value: unknown }>;
      }> };
      initialData: Record<string, unknown>;
    };
    const decision = flowStart.definition.steps[flowStart.definition.initialStepId];
    expect(decision?.optionsForState?.({
      currentStepId: flowStart.definition.initialStepId,
      history: [],
      data: flowStart.initialData
    }).map((option) => option.value)).toEqual(['approve', 'deny']);
    expect(JSON.stringify(flowStart.initialData)).toContain('scope-1');
    expect(JSON.stringify(flowStart.initialData)).toContain('scope-2');
    expect(JSON.stringify(flowStart.initialData)).toContain('Topo & Maré');
    expect(JSON.stringify(flowStart.initialData)).toContain('Cordas');
    expect(harness.transport.sentMessages).toEqual([]);
    expect(harness.listEligibleScopes).toHaveBeenCalledOnce();
    expect(harness.listEligibleScopes).toHaveBeenCalledWith(
      'identity:351910000000@c.us',
      expect.objectContaining({
        whatsAppAccountId: 'account-1',
        runtimeBindingId: 'binding-1'
      })
    );
    expect(harness.isKnownContact).toHaveBeenCalledOnce();
    expect(harness.isKnownContact).toHaveBeenCalledWith(
      '351910000000@c.us',
      expect.any(AbortSignal)
    );
    expect(harness.getKnownContacts).not.toHaveBeenCalled();
  });

  it('uses the authoritative account address in flow state and the delivery address for the private flow origin', async () => {
    const harness = await createHarness({
      resolveIdentityAddress: async (wid) => ({
        ...identityAddressResolution(wid, [wid, '118000000000000@lid'], '118000000000000@lid'),
        identityId: 'identity-1',
        canonicalWid: '351910000000@c.us',
        addressBookWid: '351910000000@c.us',
        deliveryChatId: '118000000000000@lid'
      })
    });

    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      requestId: 'request-addresses',
      requestToken: 'link-addresses',
      phone: '351910000000',
      username: 'Diogo'
    });

    expect(getLinkRequestForIdentity(harness.database, 'identity-1')).toBeUndefined();
    expect(harness.startFlowForIdentity).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity-1',
      origin: { chatId: '118000000000000@lid', context: 'private' }
    }));
    expect(harness.transport.sentMessages).toEqual([]);
  });

  it('uses one stable FlowEngine idempotency key and reuses its durable flow on an exact retry', async () => {
    const harness = await createHarness();
    const input = {
      requestId: 'request-idempotent',
      requestToken: 'link-idempotent',
      phone: '351910000000',
      username: 'Diogo',
      siteLabel: 'topomare.de',
      expiresInMinutes: 15
    };

    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, input);
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, input);

    expect(harness.inspectIdentityFlowStart).toHaveBeenCalledTimes(2);
    expect(harness.inspectIdentityFlowStart.mock.calls.map(([call]) => ({
      actorIdentityId: call.actorIdentityId,
      externalIdempotencyKey: call.externalIdempotencyKey
    }))).toEqual([
      {
        actorIdentityId: 'identity:351910000000@c.us',
        externalIdempotencyKey: galleryLinkStartKey(
          'identity:351910000000@c.us',
          'request-idempotent'
        )
      },
      {
        actorIdentityId: 'identity:351910000000@c.us',
        externalIdempotencyKey: galleryLinkStartKey(
          'identity:351910000000@c.us',
          'request-idempotent'
        )
      }
    ]);
    expect(harness.startFlowForIdentity).toHaveBeenCalledTimes(2);
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
  });

  it('rejects a changed request that reuses an existing link-flow idempotency key', async () => {
    const harness = await createHarness();
    const base = {
      requestId: 'request-conflict',
      phone: '351910000000',
      username: 'Diogo',
      siteLabel: 'topomare.de',
      expiresInMinutes: 15
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      ...base,
      requestToken: 'link-original'
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      ...base,
      requestToken: 'link-changed'
    })).rejects.toMatchObject({ statusCode: 409 });

    expect(harness.startFlowForIdentity).toHaveBeenCalledOnce();
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
  });

  it.each([
    { decision: 'approve' as const, status: 'approved', expectedText: 'WhatsApp link confirmed for Piwigo account Diogo.' },
    { decision: 'deny' as const, status: 'denied', expectedText: 'WhatsApp link request refused.' }
  ])('completes a single-scope $decision decision through the recoverable link flow', async ({
    decision,
    status,
    expectedText
  }) => {
    const harness = await createHarness();
    await startLinkRequest(harness, `request-${decision}`);
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(requestBodyParam(init, 'request_token')).toBe(`LINK-${decision.toUpperCase()}`);
      expect(requestBodyParam(init, 'whatsapp_jid')).toBe('351910000000@c.us');
      expect(requestBodyParam(init, 'decision')).toBe(decision);
      expect(requestBodyParam(init, 'completion_id')).toBe('piwigo-gallery:link-flow:piwigo-link-flow-1');
      expect(requestBodyParam(init, 'scope_id')).toBe(decision === 'approve' ? 'scope-1' : null);
      expect(requestBodyParam(init, 'eligible_scopes_json')).toBeNull();
      return piwigoOk({ status, username: 'Diogo' });
    });
    vi.stubGlobal('fetch', fetchMock);

    const dispatched = await dispatchStartedLinkDecision(harness, decision);

    expect(dispatched).toBe(true);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(harness.transport.sentMessages).toHaveLength(1);
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: expectedText,
      options: {
        idempotencyKey: 'piwigo-gallery:link-flow:piwigo-link-flow-1:result'
      }
    });
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
    expect(harness.redactPromptLockSessionData).toHaveBeenCalledWith(
      'piwigo-link-prompt-1',
      ['linkRequest']
    );
    expect(harness.flowSnapshots.get('piwigo-link-flow-1')?.state.data).toMatchObject({
      linkRequestFingerprint: expect.stringMatching(/^[a-f0-9]{64}$/)
    });
    expect(harness.flowSnapshots.get('piwigo-link-flow-1')?.state.data.linkRequest).toBeUndefined();
    expect(harness.acknowledgePromptLock).toHaveBeenCalledWith('piwigo-link-prompt-1');
  });

  it('passes every eligible scope to Piwigo when an approved link still needs a scope choice', async () => {
    const harness = await createHarness({
      eligibleScopes: [
        eligibleScope('scope-1', 'group-a@g.us', 'Topo & Maré'),
        eligibleScope('scope-2', 'group-b@g.us', 'Cordas')
      ]
    });
    await startLinkRequest(harness, 'request-multiple');
    const fetchMock = vi.fn(async (_url: string, init?: RequestInit) => {
      expect(requestBodyParam(init, 'decision')).toBe('approve');
      expect(requestBodyParam(init, 'completion_id')).toBe('piwigo-gallery:link-flow:piwigo-link-flow-1');
      expect(requestBodyParam(init, 'scope_id')).toBeNull();
      expect(JSON.parse(requestBodyParam(init, 'eligible_scopes_json') ?? 'null')).toEqual([
        { scope_id: 'scope-1', label: 'Topo & Maré' },
        { scope_id: 'scope-2', label: 'Cordas' }
      ]);
      return piwigoOk({ status: 'scope_required' });
    });
    vi.stubGlobal('fetch', fetchMock);

    await expect(dispatchStartedLinkDecision(harness, 'approve')).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledOnce();
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'WhatsApp link confirmed. Return to topomare.de to choose which group this link belongs to.'
    });
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
  });

  it('fails closed when the caller is no longer eligible before approving the link', async () => {
    const harness = await createHarness();
    await startLinkRequest(harness, 'request-membership-revoked');
    harness.listEligibleScopes.mockResolvedValueOnce([]);
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(dispatchStartedLinkDecision(harness, 'approve')).resolves.toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'I could not complete this Piwigo link request. Start it again from topomare.de.'
    });
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('acknowledges a permanent Piwigo rejection even when its application code is not an HTTP code', async () => {
    const harness = await createHarness();
    await startLinkRequest(harness, 'request-rejected');
    vi.stubGlobal('fetch', vi.fn(async () => piwigoFail('Bot secret rejected.', 4012, 403)));

    await expect(dispatchStartedLinkDecision(harness, 'approve')).resolves.toBe(true);

    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'I could not complete this Piwigo link request. Start it again from topomare.de.'
    });
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('does not confirm a response status that contradicts the selected decision', async () => {
    const harness = await createHarness();
    await startLinkRequest(harness, 'request-status-mismatch');
    vi.stubGlobal('fetch', vi.fn(async () => piwigoOk({ status: 'denied' })));

    await expect(dispatchStartedLinkDecision(harness, 'approve')).resolves.toBe(true);

    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'I could not complete this Piwigo link request. Start it again from topomare.de.'
    });
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('expires a persisted link flow without calling Piwigo', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T10:00:00.000Z'));
    const harness = await createHarness();
    await startLinkRequest(harness, 'request-expired', 1);
    vi.setSystemTime(new Date('2026-08-14T10:02:00.000Z'));
    const fetchMock = vi.fn();
    vi.stubGlobal('fetch', fetchMock);

    await expect(dispatchStartedLinkDecision(harness, 'approve', {
      expiresAt: new Date('2026-08-14T10:01:00.000Z')
    })).resolves.toBe(true);

    expect(fetchMock).not.toHaveBeenCalled();
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'This Piwigo link request has expired. Start it again from topomare.de.'
    });
    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('settles a recorded remote attempt after expiry instead of changing it to expired', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-08-14T10:00:00.000Z'));
    const harness = await createHarness();
    await startLinkRequest(harness, 'request-recover-after-expiry', 1);
    const fetchMock = vi.fn()
      .mockRejectedValueOnce(new TypeError('response lost'))
      .mockResolvedValueOnce(piwigoOk({ status: 'approved', username: 'Diogo' }));
    vi.stubGlobal('fetch', fetchMock);

    await expect(dispatchStartedLinkDecision(harness, 'approve')).rejects.toThrow('response lost');
    vi.setSystemTime(new Date('2026-08-14T10:02:00.000Z'));
    await expect(harness.lastPromptHandler?.handler(
      harness.lastDispatchedPromptLock as FlowPromptLock,
      harness.transport
    )).resolves.toBe(true);

    expect(fetchMock).toHaveBeenCalledTimes(2);
    expect(harness.transport.sentMessages[0]?.payload).toMatchObject({
      text: 'WhatsApp link confirmed for Piwigo account Diogo.'
    });
    expect(harness.listEligibleScopes).toHaveBeenCalledTimes(2);
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('registers link completion for recovery and ignores a lock after durable acknowledgement', async () => {
    const harness = await createHarness();
    expect(harness.registerPromptHandler).toHaveBeenCalledWith(
      galleryLinkDecisionPurpose(),
      expect.any(Function),
      expect.objectContaining({ recoverLocked: true })
    );
    await startLinkRequest(harness, 'request-recovery');
    const fetchMock = vi.fn(async () => piwigoOk({ status: 'approved', username: 'Diogo' }));
    vi.stubGlobal('fetch', fetchMock);

    const first = await dispatchStartedLinkDecision(harness, 'approve');
    const second = await harness.lastPromptHandler?.handler(
      harness.lastDispatchedPromptLock as FlowPromptLock,
      harness.transport
    );

    expect(first).toBe(true);
    expect(second).toBe(false);
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(harness.transport.sentMessages).toHaveLength(1);
    expect(harness.acknowledgePromptLock).toHaveBeenCalledOnce();
  });

  it('fails closed before scope discovery when identity resolution has no stable identity ID', async () => {
    const harness = await createHarness({
      resolveIdentityAddress: async (wid) => {
        const { identityId: _identityId, ...resolution } = identityAddressResolution(wid);
        return resolution;
      }
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      requestId: 'request-no-identity',
      requestToken: 'link-no-identity',
      phone: '351910000000',
      username: 'Diogo'
    })).rejects.toMatchObject({ statusCode: 404 });

    expect(harness.listEligibleScopes).not.toHaveBeenCalled();
    expect(harness.isKnownContact).not.toHaveBeenCalled();
    expect(harness.transport.sentMessages).toEqual([]);
  });

  it('rejects an identity whose service-selected account address is not a known contact', async () => {
    const harness = await createHarness({ contacts: [] });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappRegistrationOtpStart, {
      requestId: 'request-unknown-contact',
      phone: '351910000000',
      displayName: 'Unknown'
    })).rejects.toMatchObject({ statusCode: 404 });

    expect(harness.isKnownContact).toHaveBeenCalledOnce();
    expect(harness.getKnownContacts).not.toHaveBeenCalled();
    expect(harness.transport.sentMessages).toEqual([]);
    expect(getRegistrationOtp(harness.database, 'request-unknown-contact')).toBeUndefined();
  });

  it('does not create legacy pending state when private flow startup has an ambiguous failure', async () => {
    const startFlowForIdentity = vi.fn(async () => {
      throw new Error('flow start response lost');
    });
    const harness = await createHarness({ startFlowForIdentity });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
      requestId: 'request-ambiguous',
      requestToken: 'link-ambiguous',
      phone: '351910000000',
      username: 'Diogo'
    })).rejects.toThrow('flow start response lost');

    expect(getLinkRequestForIdentity(harness.database, 'identity:351910000000@c.us')).toBeUndefined();
    expect(startFlowForIdentity).toHaveBeenCalledWith(expect.objectContaining({
      actorIdentityId: 'identity:351910000000@c.us',
      externalIdempotencyKey: galleryLinkStartKey(
        'identity:351910000000@c.us',
        'request-ambiguous'
      )
    }));
    expect(harness.transport.sentMessages).toEqual([]);
  });

  it('resolves eligible scopes as an installation-gated account action', async () => {
    const harness = await createHarness({
      eligibleScopes: [eligibleScope('scope-1', 'group@g.us', 'Topo & Maré')]
    });
    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.eligibleScopesResolve, {
      whatsappJid: '351910000000@c.us'
    })).resolves.toEqual({
      whatsappJid: '351910000000@c.us',
      scopes: [{ scopeId: 'scope-1', label: 'Topo & Maré' }]
    });
    expect(harness.isEnabled).not.toHaveBeenCalled();
  });

  it('stores and schedules deduplicated new-album announcements in SQLite', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const payload = {
      eventId: 'upload-1',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      observedAt: '2026-07-07T09:30:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    };

    const result = await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, payload);
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      downloadRetryCount: 2,
      downloadNextRetryAt: '2026-07-07T12:00:00.000Z',
      downloadLastError: 'temporary gateway failure'
    }, pending.version);
    const duplicate = await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, payload);
    expect(result).toMatchObject({ accepted: true, duplicate: false, announceAt: '2026-07-07T11:30:00.000Z' });
    expect(duplicate).toMatchObject({ accepted: true, duplicate: true, announceAt: '2026-07-07T11:30:00.000Z' });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    expect(harness.queue.add).toHaveBeenCalledWith(
      'plugin.job',
      expect.objectContaining({
        payload: expect.objectContaining({
          pluginId: PIWIGO_GALLERY_PLUGIN_ID,
          jobName: 'piwigo-gallery.announce-new-album',
          scopeId: 'scope-1',
          groupWid: 'announcements@g.us'
        })
      }),
      expect.objectContaining({ delay: 90 * 60 * 1000 })
    );
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { delay?: number | undefined; jobId?: string | undefined }
    ]>;
    expect(queueCalls[1]?.[2]).toMatchObject({
      delay: 120 * 60 * 1000,
      jobId: expect.stringContaining('callback-recovery')
    });
    expect(queueCalls[1]?.[2].jobId).not.toBe(queueCalls[0]?.[2].jobId);
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'pending',
      announcementGroupWid: 'announcements@g.us',
      downloadRetryCount: 2,
      downloadNextRetryAt: '2026-07-07T12:00:00.000Z',
      albumName: 'Praia',
      files: [{ imageId: 100, sha256: sha256ForImage(100) }]
    });
  });

  it('accepts a WebUI upload observation through the source-neutral album callback', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      eventId: 'webui:scope-1:album-73:image-901',
      scopeId: 'scope-1',
      albumId: 73,
      albumName: 'WebUI Summer Upload',
      siteLabel: 'topomare.de',
      userDisplayName: 'Piwigo Administrator',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{
        imageId: 901,
        sha256: sha256ForImage(901),
        filename: 'webui-photo.jpg',
        mimeType: 'image/jpeg'
      }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T10:30:00.000Z'
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:73')).toMatchObject({
      albumId: '73',
      albumName: 'WebUI Summer Upload',
      userDisplayName: 'Piwigo Administrator',
      files: [{
        imageId: 901,
        sha256: sha256ForImage(901),
        filename: 'webui-photo.jpg',
        mimeType: 'image/jpeg'
      }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('aggregates album upload callbacks and extends the quiet-period deadline', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-1',
      observedAt: '2026-07-07T09:30:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T11:30:00.000Z'
    });
    const retrying = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...retrying,
      downloadNextRetryAt: '2026-07-07T10:30:00.000Z',
      downloadLastError: 'temporary gateway failure'
    }, retrying.version);
    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-2',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4', mimeType: 'video/mp4' }]
    })).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announceAt: '2026-07-07T12:00:00.000Z'
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      dedupeKey: 'album:42',
      observedAt: '2026-07-07T09:30:00.000Z',
      announceAt: '2026-07-07T12:00:00.000Z',
      downloadNextRetryAt: '2026-07-07T10:30:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg' },
        { imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4' }
      ]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { delay?: number | undefined; jobId?: string | undefined }
    ]>;
    expect(queueCalls[1]?.[2]).toMatchObject({
      delay: 120 * 60 * 1000,
      jobId: expect.stringContaining('callback-recovery')
    });
  });

  it('retries a merge blocked by an active claim and accepts it after the claim clears', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-claimed-1',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      claimId: 'active-claim',
      claimExpiresAt: '2026-07-07T10:05:00.000Z'
    }, pending.version);
    const retryPayload = {
      ...base,
      eventId: 'upload-claimed-2',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'video.mp4', mimeType: 'video/mp4' }]
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      retryPayload
    )).rejects.toMatchObject({ statusCode: 425 });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      claimId: 'active-claim',
      announceAt: '2026-07-07T12:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100) }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);

    const claimed = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...claimed,
      claimExpiresAt: '2026-07-07T09:59:00.000Z'
    }, claimed.version);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      retryPayload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announceAt: '2026-07-07T12:01:00.000Z'
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      announceAt: '2026-07-07T12:01:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100) },
        { imageId: 101, sha256: sha256ForImage(101) }
      ]
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')?.claimId).toBeUndefined();
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
  });

  it('requires immutable image IDs for durable album announcement callbacks', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      eventId: 'upload-token-only',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        files: [{
          downloadToken: 'one-time-token',
          sha256: sha256ForImage(100),
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-file-only',
        files: [{
          fileId: 'mutable-file-ref',
          sha256: sha256ForImage(100),
          filename: 'photo.jpg',
          mimeType: 'image/jpeg'
        }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-missing-digest',
        files: [{ imageId: 100, filename: 'photo.jpg', mimeType: 'image/jpeg' }]
      }
    )).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.queue.add).not.toHaveBeenCalled();
  });

  it('rejects a changed digest for an already observed immutable image ID', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-digest-original',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-digest-conflict',
      files: [{ imageId: 100, sha256: 'f'.repeat(64), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).rejects.toMatchObject({ statusCode: 409 });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('rejects upload observations without an album ID', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });

    await expect(harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      eventId: 'webui:scope-1:image-100',
      scopeId: 'scope-1',
      albumName: 'Unscoped album identity',
      siteLabel: 'topomare.de',
      userDisplayName: 'Piwigo Administrator',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    })).rejects.toMatchObject({ statusCode: 400 });
    expect(harness.queue.add).not.toHaveBeenCalled();
  });

  it('returns stable acceptance when an exact callback retries after its album becomes terminal', async () => {
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us'
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };

    const payload = {
      ...base,
      eventId: 'webui:scope-1:album-42:image-100',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    ) as { announcementId: string; announceAt: string };
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T12:00:00.000Z'
    }, pending.version);

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });

    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'announced',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('keeps an exact pending retry accepted after announcements are disabled', async () => {
    const config = {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us'
    };
    const harness = await createHarness({ config });
    const payload = {
      eventId: 'upload-config-retry',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    ) as { announcementId: string; announceAt: string };
    config.newAlbumAnnouncementsEnabled = false;

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(1);
  });

  it('creates a late follow-up after an active base claim completes without the new image', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 120
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      claimId: 'active-claim',
      claimExpiresAt: '2026-07-07T10:15:00.000Z'
    }, pending.version);
    const latePayload = {
      ...base,
      eventId: 'upload-late',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg', mimeType: 'image/jpeg' }]
    };

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    )).rejects.toMatchObject({ statusCode: 425 });

    const claimed = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...claimed,
      status: 'announced',
      announcedAt: '2026-07-07T10:02:00.000Z',
      claimId: undefined,
      claimExpiresAt: undefined
    }, claimed.version);
    vi.setSystemTime(new Date('2026-07-07T10:02:00.000Z'));
    const result = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    ) as { accepted: boolean; duplicate: boolean; announcementId: string; announceAt: string };

    expect(result).toMatchObject({
      accepted: true,
      duplicate: false,
      announceAt: '2026-07-07T12:02:00.000Z'
    });
    const expectedFollowupDedupeKey = `album-followup:${createHash('sha256')
      .update(JSON.stringify(['scope-1', pending.id]))
      .digest('hex')}`;
    expect(getAlbumAnnouncement(harness.database, 'scope-1', result.announcementId)).toMatchObject({
      dedupeKey: expectedFollowupDedupeKey,
      albumId: '42',
      status: 'pending',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg' }]
    });
    expect(getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')).toMatchObject({
      status: 'announced',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(2);
  });

  it('returns stable acceptance and re-enqueues recovery for an exact follow-up retry', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T10:01:00.000Z'
    }, pending.version);
    const latePayload = {
      ...base,
      eventId: 'upload-late',
      observedAt: '2026-07-07T10:01:00.000Z',
      files: [
        { imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' },
        { imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg', mimeType: 'image/jpeg' }
      ]
    };
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    ) as { announcementId: string; announceAt: string };
    const duplicate = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      latePayload
    );

    expect(duplicate).toMatchObject({
      accepted: true,
      duplicate: true,
      announcementId: first.announcementId,
      announceAt: first.announceAt
    });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)).toMatchObject({
      status: 'pending',
      files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'late.jpg' }]
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(3);
    const queueCalls = harness.queue.add.mock.calls as unknown as Array<[
      string,
      unknown,
      { jobId?: string | undefined }
    ]>;
    expect(queueCalls[2]?.[2].jobId).toContain('callback-recovery');
  });

  it('coalesces pre-completion omissions into one catch-up and rejects later album additions', async () => {
    vi.useFakeTimers();
    vi.setSystemTime(new Date('2026-07-07T10:00:00.000Z'));
    const harness = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'announcements@g.us',
        newAlbumAnnouncementDelayMinutes: 30
      }
    });
    const base = {
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo'
    };
    await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved, {
      ...base,
      eventId: 'upload-base',
      observedAt: '2026-07-07T10:00:00.000Z',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'first.jpg', mimeType: 'image/jpeg' }]
    });
    const pending = getAlbumAnnouncementByDedupeKey(harness.database, 'scope-1', 'album:42')!;
    saveAlbumAnnouncement(harness.database, {
      ...pending,
      status: 'announced',
      announcedAt: '2026-07-07T10:05:00.000Z'
    }, pending.version);

    vi.setSystemTime(new Date('2026-07-07T10:05:00.000Z'));
    const first = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-omitted-1',
        observedAt: '2026-07-07T10:01:00.000Z',
        files: [{ imageId: 101, sha256: sha256ForImage(101), filename: 'second.jpg', mimeType: 'image/jpeg' }]
      }
    ) as { accepted: boolean; duplicate: boolean; announcementId: string };
    vi.setSystemTime(new Date('2026-07-07T10:06:00.000Z'));
    const second = await harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-omitted-2',
        observedAt: '2026-07-07T10:02:00.000Z',
        files: [{ imageId: 102, sha256: sha256ForImage(102), filename: 'third.jpg', mimeType: 'image/jpeg' }]
      }
    ) as { accepted: boolean; duplicate: boolean; announcementId: string };

    expect(first).toMatchObject({ accepted: true, duplicate: false });
    expect(second).toMatchObject({ accepted: true, duplicate: true, announcementId: first.announcementId });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)).toMatchObject({
      announcementGroupWid: 'announcements@g.us',
      announceAt: '2026-07-07T10:36:00.000Z',
      files: [
        { imageId: 101, sha256: sha256ForImage(101) },
        { imageId: 102, sha256: sha256ForImage(102) }
      ]
    });

    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-genuinely-later',
        observedAt: '2026-07-07T10:05:00.001Z',
        files: [{ imageId: 103, sha256: sha256ForImage(103), filename: 'later.jpg', mimeType: 'image/jpeg' }]
      }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: true,
      announcementId: pending.id,
      reason: expect.stringContaining('after')
    });
    expect(getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)?.files).toHaveLength(2);
    const catchUp = getAlbumAnnouncement(harness.database, 'scope-1', first.announcementId)!;
    saveAlbumAnnouncement(harness.database, {
      ...catchUp,
      status: 'announced',
      announcedAt: '2026-07-07T10:07:00.000Z'
    }, catchUp.version);
    await expect(harness.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      {
        ...base,
        eventId: 'upload-after-catch-up',
        observedAt: '2026-07-07T10:04:00.000Z',
        files: [{ imageId: 104, sha256: sha256ForImage(104), filename: 'fourth.jpg', mimeType: 'image/jpeg' }]
      }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: true,
      announcementId: first.announcementId,
      reason: expect.stringContaining('catch-up')
    });
    expect(harness.queue.add).toHaveBeenCalledTimes(3);
  });

  it('uses the scoped community announcement group and rejects groups outside the scope', async () => {
    const accepted = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: '',
        newAlbumAnnouncementDelayMinutes: 1
      },
      defaultAnnouncementGroupWid: 'community-announcements@g.us',
      coveredGroupWids: ['community-announcements@g.us']
    });
    const payload = {
      eventId: 'upload-default',
      scopeId: 'scope-1',
      albumId: 42,
      albumName: 'Praia',
      siteLabel: 'topomare.de',
      userDisplayName: 'Diogo',
      files: [{ imageId: 100, sha256: sha256ForImage(100), filename: 'photo.jpg', mimeType: 'image/jpeg' }]
    };
    await expect(accepted.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      payload
    )).resolves.toMatchObject({ accepted: true, duplicate: false });

    const rejected = await createHarness({
      config: {
        enabled: true,
        newAlbumAnnouncementsEnabled: true,
        announcementGroupWid: 'outside@g.us'
      },
      coveredGroupWids: ['inside@g.us']
    });
    await expect(rejected.actions.execute(
      PIWIGO_GALLERY_EXTERNAL_ACTIONS.albumUploadObserved,
      { ...payload, eventId: 'upload-outside' }
    )).resolves.toMatchObject({
      accepted: false,
      duplicate: false,
      reason: expect.stringContaining('scope')
    });
    expect(rejected.queue.add).not.toHaveBeenCalled();
  });
});

interface HarnessOptions {
  enabledScopes?: string[] | undefined;
  config?: Record<string, unknown> | undefined;
  eligibleScopes?: ReturnType<typeof eligibleScope>[] | undefined;
  coveredGroupWids?: string[] | undefined;
  defaultAnnouncementGroupWid?: string | undefined;
  translatorForIdentity?: ReturnType<typeof vi.fn> | undefined;
  messaging?: PluginExternalActionRegistrationContext['platform']['messaging'] | undefined;
  startFlowForIdentity?: ReturnType<typeof vi.fn> | undefined;
  resolveIdentityAddress?: ((wid: string) => Promise<IdentityAddressResolution>) | undefined;
  contacts?: Array<{ wid: string; displayName?: string | undefined }> | undefined;
  registrationOtpRateLimits?: Partial<PiwigoGalleryRateLimitPolicy> | undefined;
  authCodeRateLimits?: Partial<PiwigoGalleryRateLimitPolicy> | undefined;
}

async function createHarness(options: HarnessOptions = {}) {
  const rootDir = await mkdtemp(path.join(os.tmpdir(), 'piwigo-external-actions-'));
  roots.push(rootDir);
  const databaseOptions = {
    rootDir,
    whatsAppAccountId: 'account-1',
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    declarations: piwigoGalleryDatabases,
    packageDir: path.resolve('src/plugins/official/piwigo-gallery')
  };
  await migratePluginDatabases(databaseOptions);
  const databases = createPluginDatabaseRegistry(databaseOptions);
  databaseRegistries.push(databases);
  const transport = new MockTransportAdapter('bot@mock', [], options.contacts ?? [{
    wid: '351910000000@c.us',
    displayName: 'Diogo'
  }]);
  const queue = { add: vi.fn(async () => undefined) };
  const flowSnapshots = new Map<string, FlowSessionSnapshot>();
  const startedIdentityFlows = new Map<string, FlowSessionSnapshot>();
  const inspectIdentityFlowStart = vi.fn(async (input: {
    actorIdentityId: string;
    externalIdempotencyKey?: string | undefined;
  }) => {
    const key = `${input.actorIdentityId}\u0000${input.externalIdempotencyKey ?? ''}`;
    const session = startedIdentityFlows.get(key);
    return session ? { kind: 'duplicate' as const, session } : { kind: 'available' as const };
  });
  const startFlowForIdentity = options.startFlowForIdentity ?? vi.fn(async (input: FlowIdentityStartInput) => {
    const identityFlowKey = `${input.actorIdentityId}\u0000${input.externalIdempotencyKey}`;
    const duplicate = startedIdentityFlows.get(identityFlowKey);
    if (duplicate) {
      return { flowSessionId: duplicate.id, deduplicated: true };
    }
    const flowSessionId = 'piwigo-link-flow-1';
    const session: FlowSessionSnapshot = {
      id: flowSessionId,
      flowType: input.definition.flowType,
      status: FlowSessionStatus.ACTIVE,
      chatId: input.origin.chatId,
      originChatId: input.origin.chatId,
      conversationChatId: input.origin.chatId,
      identityId: input.actorIdentityId,
      ...(input.scopeId ? { scopeId: input.scopeId } : {}),
      state: {
        currentStepId: input.definition.initialStepId,
        history: [],
        data: input.initialData ?? {}
      },
      expiresAt: new Date(Date.now() + input.definition.timeoutMinutes * 60_000)
    };
    await input.onSessionCreated?.(session);
    startedIdentityFlows.set(identityFlowKey, session);
    flowSnapshots.set(flowSessionId, session);
    return { flowSessionId };
  });
  const promptLocks = new Map<string, FlowPromptLock>();
  const promptHandlers = new Map<string, {
    handler: FlowPromptLockHandler;
    options: FlowPromptLockHandlerOptions;
  }>();
  const registerPromptHandler = vi.fn((
    purpose: string,
    handler: FlowPromptLockHandler,
    handlerOptions: FlowPromptLockHandlerOptions = {}
  ) => {
    promptHandlers.set(purpose, { handler, options: handlerOptions });
  });
  const getLockedPromptLock = vi.fn(async (flowPromptId: string) => promptLocks.get(flowPromptId));
  const getSessionSnapshot = vi.fn(async (flowSessionId: string) => flowSnapshots.get(flowSessionId));
  const promptLockDecisions = new Map<string, unknown>();
  const getPromptLockDecision = vi.fn(async (flowPromptId: string) => (
    promptLockDecisions.get(flowPromptId)
  ));
  const recordPromptLockDecision = vi.fn(async (flowPromptId: string, proposed: unknown) => {
    const existing = promptLockDecisions.get(flowPromptId);
    if (existing !== undefined) return existing;
    promptLockDecisions.set(flowPromptId, proposed);
    return proposed;
  });
  const redactPromptLockSessionData = vi.fn(async (
    flowPromptId: string,
    dataKeys: readonly string[]
  ) => {
    const lock = promptLocks.get(flowPromptId);
    const snapshot = lock?.flowSessionId
      ? flowSnapshots.get(lock.flowSessionId)
      : undefined;
    if (!lock || !snapshot) return false;
    const data = { ...snapshot.state.data };
    for (const key of dataKeys) delete data[key];
    promptLockDecisions.delete(flowPromptId);
    snapshot.state = { ...snapshot.state, data };
    return true;
  });
  const acknowledgePromptLock = vi.fn(async (flowPromptId: string) => promptLocks.delete(flowPromptId));
  const translatorForIdentity = options.translatorForIdentity ?? vi.fn(async () => defaultTranslator);
  const resolveIdentityAddress = vi.fn(options.resolveIdentityAddress ?? (async (wid: string) => {
    const resolution = identityAddressResolution(wid);
    return {
      ...resolution,
      identityId: `identity:${resolution.canonicalWid}`
    };
  }));
  const resolveIdentityReference = vi.fn(async (reference: string) => {
    const digits = reference.replace(/\D/g, '');
    const wid = reference.includes('@') ? reference : `${digits}@c.us`;
    return resolveIdentityAddress(wid);
  });
  const getKnownContacts = vi.fn(async () => transport.getKnownContacts());
  const isKnownContact = vi.fn(async (wid: string) => transport.isKnownContact(wid));
  const context = {
    pluginId: PIWIGO_GALLERY_PLUGIN_ID,
    manifest: piwigoGalleryManifest,
    whatsAppAccountId: 'account-1',
    runtimeBindingId: 'binding-1',
    config: {
      PIWIGO_GALLERY_DEFAULT_BASE_URL: 'https://gallery.example',
      PIWIGO_GALLERY_DEFAULT_BOT_SECRET: 'secret'
    },
    logger,
    audit: { record: vi.fn(async () => undefined) },
    dataStore: new MemoryPluginDataStore(),
    ephemeralStore: new MemoryPluginEphemeralStore(PIWIGO_GALLERY_PLUGIN_ID),
    databases,
    queue,
    flowEngine: {
      register: vi.fn(),
      registerPromptHandler,
      inspectIdentityFlowStart,
      startFlowForIdentity,
      getLockedPromptLock,
      getSessionSnapshot,
      getPromptLockDecision,
      recordPromptLockDecision,
      redactPromptLockSessionData,
      acknowledgePromptLock
    },
    i18n: { translatorForIdentity },
    configFor: vi.fn(async () => options.config ?? {
      enabled: true,
      newAlbumAnnouncementsEnabled: true,
      announcementGroupWid: 'announcements@g.us',
      newAlbumAnnouncementDelayMinutes: 120
    }),
    enabledFor: vi.fn(async () => true),
    communityAnnouncementGroupWidForScope: vi.fn(async () => options.defaultAnnouncementGroupWid),
    coveredGroupsForScope: vi.fn(async (scopeId: string) =>
      (options.coveredGroupWids ?? ['announcements@g.us']).map((groupWid, index) => ({
        scopeId,
        groupId: `group-${index}`,
        groupWid,
        managementMode: 'MANAGE' as const
      }))),
    platform: {
      messaging: options.messaging ?? transport,
      contacts: {
        resolveIdentityReference,
        getKnownContacts,
        isKnownContact
      }
    }
  } as unknown as PluginExternalActionRegistrationContext;
  const listEligibleScopes = vi.fn(async () => options.eligibleScopes ?? [
    eligibleScope('scope-1', 'group@g.us', 'Topo & Maré')
  ]);
  const registrations = createPiwigoGalleryExternalActions(context, {
    listEligibleScopes: listEligibleScopes as never,
    ...(options.registrationOtpRateLimits
      ? { registrationOtpRateLimits: options.registrationOtpRateLimits }
      : {}),
    ...(options.authCodeRateLimits ? { authCodeRateLimits: options.authCodeRateLimits } : {})
  });
  const enabledScopes = new Set(options.enabledScopes ?? ['scope-1']);
  const isEnabled = vi.fn(async (_pluginId: string, scopeId: string) => enabledScopes.has(scopeId));
  const actions = new PluginExternalActionRegistry({
    pluginManager: { isEnabled },
    isPluginLoaded: (pluginId) => pluginId === PIWIGO_GALLERY_PLUGIN_ID,
    audit: { record: vi.fn(async () => undefined) },
    logger
  });
  actions.register({ manifest: piwigoGalleryManifest }, registrations);
  return {
    actions,
    listEligibleScopes,
    resolveIdentityAddress,
    getKnownContacts,
    isKnownContact,
    registrations,
    transport,
    queue,
    inspectIdentityFlowStart,
    startFlowForIdentity,
    registerPromptHandler,
    promptHandlers,
    flowSnapshots,
    promptLocks,
    getLockedPromptLock,
    getSessionSnapshot,
    getPromptLockDecision,
    recordPromptLockDecision,
    redactPromptLockSessionData,
    acknowledgePromptLock,
    lastPromptHandler: undefined as { handler: FlowPromptLockHandler; options: FlowPromptLockHandlerOptions } | undefined,
    lastDispatchedPromptLock: undefined as FlowPromptLock | undefined,
    isEnabled,
    database: galleryDatabase(databases)
  };
}

type PiwigoExternalActionHarness = Awaited<ReturnType<typeof createHarness>>;

async function startLinkRequest(
  harness: PiwigoExternalActionHarness,
  requestId: string,
  expiresInMinutes = 15
): Promise<void> {
  await harness.actions.execute(PIWIGO_GALLERY_EXTERNAL_ACTIONS.whatsappLinkRequestStart, {
    requestId,
    requestToken: `link-${requestId.replace(/^request-/, '')}`,
    phone: '351910000000',
    username: 'Diogo',
    siteLabel: 'topomare.de',
    expiresInMinutes
  });
}

async function dispatchStartedLinkDecision(
  harness: PiwigoExternalActionHarness,
  decision: 'approve' | 'deny',
  patch: Partial<FlowSessionSnapshot> = {}
): Promise<boolean | void> {
  const startInput = harness.startFlowForIdentity.mock.calls.at(-1)?.[0] as FlowIdentityStartInput | undefined;
  if (!startInput) throw new Error('Expected the Piwigo external action to start a FlowEngine flow.');
  const flowSessionId = 'piwigo-link-flow-1';
  const purpose = galleryLinkDecisionPurpose();
  const promptRegistration = harness.promptHandlers.get(purpose);
  if (!promptRegistration) throw new Error('Expected the Piwigo link-flow completion handler to be registered.');
  const lock: FlowPromptLock = {
    flowPromptId: 'piwigo-link-prompt-1',
    purpose,
    flowSessionId,
    stepId: startInput.definition.initialStepId,
    subjectType: 'flow-session',
    subjectId: flowSessionId,
    voterIdentityId: startInput.actorIdentityId,
    voterWid: startInput.origin.chatId,
    selectedOptions: [{ id: decision, label: decision, number: decision === 'approve' ? 1 : 2 }],
    selectionRule: PollSelectionRule.SINGLE
  };
  const snapshot: FlowSessionSnapshot = {
    id: flowSessionId,
    flowType: startInput.definition.flowType,
    status: FlowSessionStatus.COMPLETED,
    chatId: startInput.origin.chatId,
    originChatId: startInput.origin.chatId,
    conversationChatId: startInput.origin.chatId,
    identityId: startInput.actorIdentityId,
    ...(startInput.scopeId ? { scopeId: startInput.scopeId } : {}),
    state: {
      currentStepId: startInput.definition.initialStepId,
      history: [startInput.definition.initialStepId],
      data: {
        ...startInput.initialData,
        decision: [decision]
      }
    },
    expiresAt: new Date(Date.now() + 15 * 60_000),
    ...patch
  };
  harness.promptLocks.set(lock.flowPromptId, lock);
  harness.flowSnapshots.set(flowSessionId, snapshot);
  harness.lastPromptHandler = promptRegistration;
  harness.lastDispatchedPromptLock = lock;
  return promptRegistration.handler(lock, harness.transport);
}

function eligibleScope(
  scopeId: string,
  groupWid: string,
  label: string,
  linkChoiceKey = groupWid
) {
  return {
    scopeId,
    groupId: `${scopeId}-group`,
    groupWid,
    linkChoiceKey,
    label,
    config: {},
    connection: { baseUrl: 'https://gallery.example', botSecret: 'secret' }
  };
}

function defaultTranslator(key: string, params: Record<string, unknown> = {}): string {
  const template = piwigoGalleryMessages[key] ?? key;
  return template.replace(/\{([^}]+)\}/g, (_, name: string) => String(params[name] ?? ''));
}

function requestBodyParam(init: RequestInit | undefined, name: string): string | null {
  const body = init?.body;
  if (body instanceof URLSearchParams) {
    return body.get(name);
  }
  if (body instanceof FormData) {
    const value = body.get(name);
    return typeof value === 'string' ? value : null;
  }
  if (typeof body === 'string') {
    return new URLSearchParams(body).get(name);
  }
  return null;
}

function piwigoOk(result: unknown): Response {
  return new Response(JSON.stringify({ stat: 'ok', result }));
}

function piwigoFail(message: string, err: number, httpStatus = 200): Response {
  return new Response(
    JSON.stringify({ stat: 'fail', err, message }),
    { status: httpStatus }
  );
}

function galleryLinkStartKey(identityId: string, requestId: string): string {
  const digest = createHash('sha256')
    .update(JSON.stringify(['binding-1', identityId, requestId]))
    .digest('hex');
  return `piwigo-gallery:link-request:${digest}`;
}

function sha256ForImage(imageId: number): string {
  return createHash('sha256').update(`image:${imageId}`).digest('hex');
}
