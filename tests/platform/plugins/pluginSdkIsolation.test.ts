import { build } from 'esbuild';
import { runInNewContext } from 'node:vm';
import * as crypto from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { z } from 'zod';
import { isPluginServiceNotInvokedError, PluginServiceNotInvokedError } from '../../../src/platform/pluginRuntime/pluginServices';
import type { HookPlugin } from '../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/hook-plugin';
import type { CommandPlugin } from '../../../.cache/official-plugin-tests/community-subgroups/node_modules/@wabs/plugin-sdk/dist/command-plugin';
import { AssistantCancelledError, isAssistantCancellation } from '../../../src/platform/nlAssistant/cancellation';
import { ChatArchiveExportTooLargeError, isChatArchiveExportTooLargeError } from '../../../src/platform/chatArchive/chatArchiveExportService';
import * as transportErrors from '../../../src/platform/transport/transportErrors';
import * as communityErrors from '../../../packages/plugin-sdk/src/community-errors';
import { IncompletePollVoteReadbackError } from '../../../src/platform/transport/pollVoteReadback';
import type { ArchiveHookPluginContext } from '../../../.cache/official-plugin-tests/send-group-history/node_modules/@wabs/plugin-sdk/dist/archive-hook-plugin';
import type { CommunityCommandPluginContext, CommunityServicePluginContext } from '../../../.cache/official-plugin-tests/community-subgroups/node_modules/@wabs/plugin-sdk/dist/community-operations';
import { testMessageActor } from '../../identityAddressTestDouble';
import { MemoryPluginEphemeralStore } from '../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';

describe('independently bundled plugin SDK', () => {
  it('preserves subgroup creation uncertainty and checkpoints across independent packages', async () => {
    const foreign = await isolatedBundle(`export * from './packages/plugin-sdk/src/community-errors';`) as typeof communityErrors;
    const uncertain = new foreign.ManagedCommunitySubgroupPreCreateError({
      unitId: 'fixture-scope', parentCommunityWid: 'fixture-community@g.us', title: 'Fixture subgroup',
      creatorIdentityId: 'fixture-creator', providerId: 'fixture', certainty: 'unknown', details: {}
    } as never, new Error('Fixture timeout'));
    expect(communityErrors.isManagedCommunitySubgroupPreCreateError(uncertain)).toBe(true);
    expect(uncertain.retryableWithoutCheckpoint).toBe(false);
    const notCreated = new foreign.ManagedCommunitySubgroupPreCreateError({ ...uncertain.provisioning, certainty: 'not_created' }, new Error('Fixture unavailable'));
    expect(notCreated.retryableWithoutCheckpoint).toBe(true);
    const checkpoint = new foreign.ManagedCommunitySubgroupProvisioningError('link_parent', {
      unitId: 'fixture-scope', created: { chatId: 'created-fixture@g.us' }
    } as never, new Error('Fixture linking failure'));
    expect(communityErrors.isManagedCommunitySubgroupProvisioningError(checkpoint)).toBe(true);
    expect(checkpoint.stage).toBe('link_parent');
    expect(checkpoint.created.chatId).toBe('created-fixture@g.us');
    expect(communityErrors.isManagedCommunitySubgroupPreCreateError({ code: uncertain.code })).toBe(false);
  });

  it('preserves transport delivery certainty and error identity across independent packages', async () => {
    const foreign = await isolatedBundle(`export * from './packages/plugin-sdk/src/transport-errors'; export { IncompletePollVoteReadbackError } from './packages/plugin-sdk/src/poll-readback';`) as typeof transportErrors & { IncompletePollVoteReadbackError: typeof IncompletePollVoteReadbackError };
    const throttled = new foreign.TransportRateLimitError({ providerId: 'fixture', method: 'sendText', source: 'provider', outcome: 'not_attempted', retryAfterMs: 50 });
    expect(transportErrors.isTransportRateLimitError(throttled)).toBe(true);
    expect(transportErrors.findTransportRateLimitError(new Error('wrapped', { cause: throttled }))).toBe(throttled);
    const missing = new foreign.TransportGroupNotFoundError();
    expect(missing).toBeInstanceOf(transportErrors.TransportGroupNotFoundError);
    expect(missing).toBeInstanceOf(transportErrors.TransportDeliveryError);
    expect(missing).not.toBeInstanceOf(transportErrors.TransportFileTooLargeError);
    expect(transportErrors.isDefinitelyNotSentTransportError(missing)).toBe(true);
    const uncertain = new foreign.TransportDeliveryError('fixture timeout', 'unknown', 'delivery_unknown');
    expect(transportErrors.isDefinitelyNotSentTransportError(uncertain)).toBe(false);
    expect(transportErrors.isTransportRateLimitError({ name: 'TransportRateLimitError', retryAfterMs: 50 })).toBe(false);
    const readback = new foreign.IncompletePollVoteReadbackError({ coverage: 'incomplete', pollWaMsgId: 'fixture-poll', votes: [] } as never);
    expect(readback).toBeInstanceOf(IncompletePollVoteReadbackError);
  });

  it('bundles subgroup flows with portable state capabilities and retains disabled settings and actor checks', async () => {
    const bundled = await isolatedBundle(`export { default as plugin } from './.cache/official-plugin-tests/community-subgroups/src';`, ['.cache/official-plugin-tests/community-subgroups/src/']) as {
      plugin: CommandPlugin<CommunityCommandPluginContext, CommunityServicePluginContext>;
    };
    const registrations: unknown[][] = [];
    const context: CommunityCommandPluginContext = {
      pluginId: bundled.plugin.manifest.pluginId, manifest: bundled.plugin.manifest,
      router: { register: (...args: unknown[]) => { registrations.push(args); }, listCommands: () => [], replaceNamespaceAliasesAtomically: () => {} },
      i18n: { translator: () => (key: string) => key, translatorForIdentity: async () => (key: string) => key },
      configFor: async () => ({ enabled: false, maxParticipants: 7, creationPolicy: { joinApproval: true } }),
      dataStore: { get: async () => undefined, list: async () => [], set: async () => {}, delete: async () => 0 },
      flowEngine: {
        registerDefinitionResolver: () => undefined,
        startFlow: async () => { throw new Error('Unexpected flow while subgroup plugin is disabled'); },
        getSessionSnapshot: async () => undefined,
        registerPromptHandler: () => { throw new Error('Unexpected prompt handler while disabled'); }
      }
    };
    await bundled.plugin.registerCommands?.(context);
    const create = registrations.find(args => args[0] === 'subgroup' && args[1] === 'create');
    expect(create).toBeDefined();
    const handler = create![3] as (context: unknown) => Promise<unknown>;
    expect(await handler({ actor: testMessageActor('fixture@c.us'), scopeId: 'fixture-scope', t: (key: string) => key })).toMatchObject({ handled: true, text: 'official.community-subgroups.disabled' });
    expect(bundled.plugin.manifest.configSchema.parse({ maxParticipants: 7, creationPolicy: { joinApproval: true } })).toMatchObject({ maxParticipants: 7, creationPolicy: { joinApproval: true } });
    let mutationCalls = 0;
    const services = bundled.plugin.registerServices?.({
      pluginId: bundled.plugin.manifest.pluginId, manifest: bundled.plugin.manifest,
      configFor: async () => ({}), enabledFor: async () => true,
      ephemeralStore: new MemoryPluginEphemeralStore(bundled.plugin.manifest.pluginId),
      platform: { communityOperations: { createManagedCommunitySubgroupCandidate: async () => { mutationCalls += 1; throw new Error('Unexpected mutation'); } } as never }
    });
    const method = services?.[0]?.methods[0];
    expect(method).toBeDefined();
    await expect(method!.handler({ title: 'Fixture subgroup', parentCommunityWid: 'fixture@g.us' }, { scopeId: 'fixture-scope' } as never)).rejects.toThrow('requires an actor');
    expect(mutationCalls).toBe(0);
  });

  it('recognizes archive export limits across independent SDK copies', async () => {
    const bundled = await isolatedBundle(`export { ChatArchiveExportTooLargeError } from './packages/plugin-sdk/src/chat-archive';`) as { ChatArchiveExportTooLargeError: typeof ChatArchiveExportTooLargeError };
    const error = new bundled.ChatArchiveExportTooLargeError({ filename: 'fixture.pdf', mimeType: 'application/pdf', sizeBytes: 101, maxBytes: 100, messageCount: 2, chatTitle: 'Fixture group', format: 'pdf' });
    expect(error).not.toBeInstanceOf(ChatArchiveExportTooLargeError);
    expect(isChatArchiveExportTooLargeError(error)).toBe(true);
    expect(error.maxBytes).toBe(100);
    expect(isChatArchiveExportTooLargeError(new Error('Archive too large'))).toBe(false);
  });

  it('bundles history delivery without the host archive renderer or account database', async () => {
    const bundled = await isolatedBundle(`export { default as plugin } from './.cache/official-plugin-tests/send-group-history/src';`, ['.cache/official-plugin-tests/send-group-history/src/']) as { plugin: HookPlugin<ArchiveHookPluginContext> };
    const scopes: string[] = [];
    const hooks = bundled.plugin.registerHooks({
      pluginId: bundled.plugin.manifest.pluginId, manifest: bundled.plugin.manifest,
      ephemeralStore: new MemoryPluginEphemeralStore(bundled.plugin.manifest.pluginId),
      enabledFor: async () => true,
      configFor: async unitId => { scopes.push(unitId); return { enabled: false, introText: 'Preserved caption' }; },
      logger: { warn: () => { throw new Error('Unexpected disabled-hook diagnostic'); } },
      i18n: { translatorForIdentity: async () => () => { throw new Error('Unexpected disabled-hook translation'); } },
      exportChatArchive: async () => { throw new Error('Unexpected export while disabled'); }
    });
    expect(await hooks?.onParticipantChange?.({ pluginId: bundled.plugin.manifest.pluginId, scopeId: 'fixture-scope', eventId: 'fixture-join', chatId: 'fixture@g.us', receivedAt: new Date(), action: 'join', affectedIdentities: [], botIdentityIds: [] })).toBeUndefined();
    expect(scopes).toEqual(['fixture-scope']);
    expect(bundled.plugin.manifest.configSchema.parse({ introText: 'Preserved caption', formats: ['txt', 'html'] })).toMatchObject({ introText: 'Preserved caption', formats: ['txt', 'html'] });
  });

  it('recognizes cancellation across independently installed SDK copies', async () => {
    const bundled = await isolatedBundle(`export { AssistantCancelledError, throwIfAborted } from './packages/plugin-sdk/src/cancellation';`) as {
      AssistantCancelledError: typeof AssistantCancelledError;
      throwIfAborted(signal: AbortSignal): void;
    };
    const error = new bundled.AssistantCancelledError();
    expect(error).not.toBeInstanceOf(AssistantCancelledError);
    expect(isAssistantCancellation(error)).toBe(true);
    expect(isAssistantCancellation(new Error('Assistant request cancelled.'))).toBe(false);
    const controller = new AbortController();
    controller.abort('Stopped');
    try {
      bundled.throwIfAborted(controller.signal);
      throw new Error('Expected cancellation');
    } catch (error) {
      expect(isAssistantCancellation(error)).toBe(true);
    }
  });

  it('bundles weather commands, assistant tools and service contracts without host or provider implementations', async () => {
    const bundled = await isolatedBundle(`export { default as plugin } from './.cache/official-plugin-tests/weather/src';`, ['.cache/official-plugin-tests/weather/src/']) as { plugin: CommandPlugin };
    const registrations: unknown[][] = [];
    const context = {
      router: {
        register: (...args: unknown[]) => { registrations.push(args); },
        listCommands: () => [],
        replaceNamespaceAliasesAtomically: () => { throw new Error('Unexpected alias mutation'); }
      },
      i18n: { translator: () => (key: string) => key }
    };
    await bundled.plugin.registerCommands?.(context);
    expect(registrations).toHaveLength(1);
    expect(registrations[0]?.slice(0, 2)).toEqual(['weather', '*']);
    expect(registrations[0]?.[2]).toMatchObject({ pluginId: 'official.weather', mutation: 'none' });
    const tools = bundled.plugin.registerAssistantTools?.(context);
    expect(tools?.[0]?.descriptor).toMatchObject({ name: 'official.weather.query', approval: 'never' });
    expect(tools?.[0]?.inputSchema.safeParse({ location: 'Lisbon', startDay: 2, endDay: 1 }).success).toBe(false);
    const services = bundled.plugin.registerServices?.({
      pluginId: 'official.weather', manifest: bundled.plugin.manifest,
      ephemeralStore: new MemoryPluginEphemeralStore('official.weather'),
      enabledFor: async () => true,
      configFor: async () => ({ enabled: false, units: { temperatureUnit: 'fahrenheit' } })
    });
    expect(services?.[0]?.serviceId).toBe('official.weather.v2');
    expect(bundled.plugin.manifest.configSchema.parse({ units: { temperatureUnit: 'fahrenheit' } })).toMatchObject({ units: { temperatureUnit: 'fahrenheit' } });
  });

  it('recognizes a pre-invocation failure across package copies without class identity', async () => {
    const plugin = await isolatedBundle(`
      export { PluginServiceNotInvokedError } from './packages/plugin-sdk/src/services';
    `) as { PluginServiceNotInvokedError: typeof PluginServiceNotInvokedError };
    const error = new plugin.PluginServiceNotInvokedError('Provider unavailable');
    expect(error).not.toBeInstanceOf(PluginServiceNotInvokedError);
    expect(isPluginServiceNotInvokedError(error)).toBe(true);
    expect(isPluginServiceNotInvokedError(new Error('Provider was invoked'))).toBe(false);
    expect(isPluginServiceNotInvokedError({ name: 'PluginServiceNotInvokedError' })).toBe(false);
  });

  it('keeps validation and timezone helpers self-contained with an independent Zod copy', async () => {
    const plugin = await isolatedBundle(`
      import { z } from 'zod';
      export const input = z.object({ value: z.string().min(1) }).strict();
      export { canonicalTimezone, unitClockMetadataSchema } from './packages/plugin-sdk/src/clock';
    `) as {
      input: z.ZodTypeAny;
      canonicalTimezone: (value: string) => string;
      unitClockMetadataSchema: z.ZodTypeAny;
    };
    const result = plugin.input.safeParse({ value: 1 });
    expect(result.success).toBe(false);
    if (!result.success) expect(result.error).not.toBeInstanceOf(z.ZodError);
    expect(plugin.input.parse({ value: 'ready' })).toEqual({ value: 'ready' });
    expect(plugin.canonicalTimezone(' Europe/Lisbon ')).toBe('Europe/Lisbon');
    expect(plugin.unitClockMetadataSchema.safeParse({ timezoneConfigPaths: ['__proto__.timezone'] }).success).toBe(false);
  });

  it('bundles member-tag hooks with only their own source and the SDK, preserving inherited scope settings', async () => {
    const bundled = await isolatedBundle(`export { default as plugin } from './.cache/official-plugin-tests/community-permanent-member-tag/src';`, ['.cache/official-plugin-tests/community-permanent-member-tag/src/']) as { plugin: HookPlugin };
    const hooks = bundled.plugin.registerHooks({
      pluginId: bundled.plugin.manifest.pluginId,
      manifest: bundled.plugin.manifest,
      ephemeralStore: new MemoryPluginEphemeralStore(bundled.plugin.manifest.pluginId),
      enabledFor: async () => true,
      configFor: async unitId => unitId === 'child-scope' ? { memberTag: 'Child customization' } : { memberTag: 'Parent customization' },
      coveredGroupsForScope: async () => [
        { scopeId: 'child-scope', groupId: 'child', groupWid: 'child@g.us', managementMode: 'MANAGE' },
        { scopeId: 'parent-scope', groupId: 'parent', groupWid: 'parent@g.us', managementMode: 'MANAGE' }
      ]
    });
    expect(await hooks?.onPluginJob?.({ pluginId: bundled.plugin.manifest.pluginId, scopeId: 'parent-scope', jobName: 'reconcile-covered-groups', payload: {}, runAt: new Date(), receivedAt: new Date() })).toEqual([
      { type: 'group.setMemberTag', groupWid: 'child@g.us', tag: 'Child customization', reason: bundled.plugin.manifest.pluginId },
      { type: 'group.setMemberTag', groupWid: 'parent@g.us', tag: 'Parent customization', reason: bundled.plugin.manifest.pluginId }
    ]);
  });

  it('bundles address-book hooks without a host database or resolver implementation', async () => {
    const bundled = await isolatedBundle(`export { default as plugin } from './.cache/official-plugin-tests/address-book-sync/src';`, ['.cache/official-plugin-tests/address-book-sync/src/']) as { plugin: HookPlugin };
    const scopes: string[] = [];
    const hooks = bundled.plugin.registerHooks({
      pluginId: bundled.plugin.manifest.pluginId,
      manifest: bundled.plugin.manifest,
      ephemeralStore: new MemoryPluginEphemeralStore(bundled.plugin.manifest.pluginId),
      enabledFor: async () => true,
      configFor: async unitId => { scopes.push(unitId); return { enabled: false, suffix: 'Preserved customization' }; }
    });
    expect(await hooks?.onParticipantChange?.({ pluginId: bundled.plugin.manifest.pluginId, scopeId: 'own-scope', eventId: 'fixture-event', chatId: 'fixture@g.us', action: 'join', receivedAt: new Date(), affectedIdentities: [], botIdentityIds: [] })).toBeUndefined();
    expect(scopes).toEqual(['own-scope']);
  });
});

async function isolatedBundle(contents: string, ownPluginRoots: string[] = []): Promise<unknown> {
  const result = await build({
    stdin: { contents, resolveDir: process.cwd(), loader: 'ts' },
    bundle: true,
    write: false,
    platform: 'node',
    format: 'cjs',
    target: 'node22',
    metafile: true
  });
  // An extracted helper must not pull in host configuration or implementation.
  expect(Object.keys(result.metafile.inputs).map(file => file.replaceAll('\\', '/')).filter(file => file.startsWith('src/') && !ownPluginRoots.some(root => file.startsWith(root)))).toEqual([]);
  const module = { exports: {} };
  runInNewContext(result.outputFiles[0]!.text, {
    module, exports: module.exports, URL,
    require: (id: string) => {
      if (id === 'node:crypto') return crypto;
      throw new Error(`Unexpected isolated plugin import: ${id}`);
    }
  }, { timeout: 5_000 });
  return module.exports;
}
