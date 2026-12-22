import type { ArchiveHookPluginContext } from '../../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/archive-hook-plugin';
import type { PluginOperatorActionContext } from '../../../../.cache/official-plugin-tests/address-book-sync/node_modules/@wabs/plugin-sdk/dist/operator-actions';
import { enqueuePluginJob } from '../../../../src/platform/jobs/queue';
import { vi } from 'vitest';
import type { Logger } from 'pino';
import { HistoricalI18n as I18nService } from '../../../fixtures/historicalHost';
import { logger } from '../../../../src/platform/logging/logger';
import type { PluginManifest } from '../../../../src/platform/pluginRuntime/manifest';
import type {
  PluginDataStore,
  PluginDataStoreRecord
} from '../../../../src/platform/pluginRuntime/manager/pluginDataStore';
import { MemoryPluginEphemeralStore } from '../../../../src/platform/pluginRuntime/runtime/pluginEphemeralStore';
import type {
  PluginGroupCapabilities,
  PluginRuntimeCatalog,
  PluginRuntimeContext
} from '../../../../src/platform/pluginRuntime/runtime/pluginRuntimeContext';
import type { StableIdentityAddressResolution } from '../../../../src/platform/identity/identityAddressService';
import type { BotPlugin } from '../../../../src/platform/pluginRuntime/types';
import type { CommandRouter, RegisteredCommand } from '../../../../src/adminBot/router/commandRouter';
import { HistoricalRouter as Router } from '../../../fixtures/historicalHost';
import { parseCommand } from '../../../../src/adminBot/router/commandParser';
import { MockTransportAdapter, type NormalizedMessage } from '../../../support/transportTypes';
import { identityAddressResolution, testMessageActor } from '../../../identityAddressTestDouble';

/** Model the host capability after a fixture has selected or overridden its queue. */
export function bindHostPluginJobs<T extends object>(context: T, preserveExisting = false): NoInfer<T> & { enqueuePluginJob: NonNullable<PluginRuntimeContext['enqueuePluginJob']> } {
  type JobFixture = Pick<PluginRuntimeContext, 'pluginId' | 'queue' | 'enqueuePluginJob'>;
  const existing = preserveExisting ? (context as T & JobFixture).enqueuePluginJob : undefined;
  const bound: T & { enqueuePluginJob: NonNullable<PluginRuntimeContext['enqueuePluginJob']> } = {
    ...context, enqueuePluginJob: existing ?? ((input) => {
      const current = bound as typeof bound & JobFixture;
      if (!current.pluginId || !current.queue) throw new Error('Fixture requires a plugin owner and queue');
      const { scopeId, ...job } = input as typeof input & { scopeId?: string };
      return enqueuePluginJob(current.queue, { ...job, unitId: job.unitId ?? scopeId, pluginId: current.pluginId });
    }) };
  return bound;
}

export class MemoryPluginDataStore implements PluginDataStore {
  private readonly records = new Map<string, PluginDataStoreRecord>();
  private nextId = 1;

  async get<T = unknown>(key: string, unitId?: string | undefined): Promise<T | undefined> {
    return this.records.get(this.key(key, unitId))?.valueJson as T | undefined;
  }

  async list(): Promise<PluginDataStoreRecord[]> {
    return [...this.records.values()]
      .sort((left, right) => left.id.localeCompare(right.id))
      .map((record) => ({ ...record }));
  }

  async set(key: string, value: unknown, unitId?: string | undefined): Promise<void> {
    const recordKey = this.key(key, unitId);
    const existing = this.records.get(recordKey);
    this.records.set(recordKey, {
      id: existing?.id ?? `memory-plugin-data-${this.nextId++}`,
      unitId: unitId ?? null,
      key,
      valueJson: value
    });
  }

  async delete(key: string, unitId?: string | undefined): Promise<number> {
    return this.records.delete(this.key(key, unitId)) ? 1 : 0;
  }

  values(): unknown[] {
    return [...this.records.values()].map((record) => record.valueJson);
  }

  private key(key: string, unitId?: string | undefined): string {
    return JSON.stringify([unitId ?? null, key]);
  }
}

// Only old SDK consumers see the former scope field.
export class HistoricalPluginDataStore extends MemoryPluginDataStore {
  override async list() {
    return (await super.list()).map(record => ({ ...record, scopeId: record.unitId }));
  }
}

// The pinned 0.3 hook plugins receive their own manifest, archive and group types.
type FrozenHooks = ArchiveHookPluginContext & PluginOperatorActionContext;
export function historicalHookContext(input: Pick<FrozenHooks, 'manifest' | 'pluginId'> &
  Partial<FrozenHooks> & {
    config?: Record<string, unknown>;
    getGroupParticipants?: PluginRuntimeContext['getGroupParticipants'];
  }): FrozenHooks & { audit: PluginRuntimeContext['audit'] } {
  const { config, ...overrides } = input;
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), input.manifest.messageNamespace, input.manifest.defaultMessages);
  return {
    logger, i18n, ephemeralStore: new MemoryPluginEphemeralStore(input.pluginId),
    configFor: vi.fn().mockResolvedValue(config ?? {}),
    enabledFor: vi.fn().mockResolvedValue(true),
    resolveIdentityAddress: async wid => identityAddressResolution(wid),
    ...overrides,
    audit: { record: vi.fn().mockResolvedValue(undefined) }
  };
}

export function runtimeContext(input: {
  pluginId: string;
  manifest: PluginManifest;
  config?: Record<string, unknown> | undefined;
  dataStore?: MemoryPluginDataStore | undefined;
  ephemeralStore?: MemoryPluginEphemeralStore | undefined;
  audit?: PluginRuntimeContext['audit'] | undefined;
  exportChatArchive?: PluginRuntimeContext['exportChatArchive'] | undefined;
  exportChatArchiveSet?: PluginRuntimeContext['exportChatArchiveSet'] | undefined;
  resolveIdentityAddress?: ((wid: string) => Promise<StableIdentityAddressResolution>) | undefined;
  resolveStableIdentityById?: PluginRuntimeContext['resolveStableIdentityById'] | undefined;
  commandInventory?: (() => RegisteredCommand[]) | undefined;
  catalog?: PluginRuntimeCatalog | undefined;
  configFor?: PluginRuntimeContext['configFor'] | undefined;
  coveredGroupsForScope?: PluginRuntimeContext['coveredGroupsForUnit'] | undefined;
  coveredGroupsForUnit?: PluginRuntimeContext['coveredGroupsForUnit'] | undefined;
  botCapabilitiesFor?: ((groupWid: string) => Promise<PluginGroupCapabilities | undefined>) | undefined;
  getGroupParticipants?: PluginRuntimeContext['getGroupParticipants'] | undefined;
  getUserProfileNames?: PluginRuntimeContext['getUserProfileNames'] | undefined;
  isKnownContact?: PluginRuntimeContext['isKnownContact'] | undefined;
  explainPermission?: PluginRuntimeContext['explainPermission'] | undefined;
}): PluginRuntimeContext {
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), input.manifest.messageNamespace, input.manifest.defaultMessages);
  const queue = { add: vi.fn().mockResolvedValue(undefined) } as never;
  return {
    pluginId: input.pluginId,
    manifest: input.manifest,
    config: {} as never,
    logger: logger as Logger,
    audit: input.audit ?? { record: vi.fn().mockResolvedValue(undefined) },
    dataStore: input.dataStore ?? new MemoryPluginDataStore(),
    ephemeralStore: input.ephemeralStore ?? new MemoryPluginEphemeralStore(input.pluginId),
    queue,
    enqueuePluginJob: (job) => enqueuePluginJob(queue, { ...job, pluginId: input.pluginId }),
    i18n: i18n.host,
    configFor: input.configFor ?? vi.fn().mockResolvedValue(input.config ?? {}),
    enabledFor: vi.fn().mockResolvedValue(true),
    resolveIdentityAddress: (input.resolveIdentityAddress ?? (async (wid) => identityAddressResolution(wid))) as NonNullable<PluginRuntimeContext['resolveIdentityAddress']>,
    ...(input.resolveStableIdentityById ? { resolveStableIdentityById: input.resolveStableIdentityById } : {}),
    ...(input.exportChatArchive ? { exportChatArchive: input.exportChatArchive } : {}),
    ...(input.exportChatArchiveSet ? { exportChatArchiveSet: input.exportChatArchiveSet } : {}),
    ...(input.commandInventory ? { commandInventory: input.commandInventory } : {}),
    ...(input.catalog ? { catalog: input.catalog } : {}),
    ...(input.coveredGroupsForScope ? { coveredGroupsForScope: input.coveredGroupsForScope } : {}),
    ...(input.coveredGroupsForUnit ? { coveredGroupsForUnit: input.coveredGroupsForUnit } : {}),
    ...(input.botCapabilitiesFor ? { botCapabilitiesFor: input.botCapabilitiesFor } : {}),
    ...(input.getGroupParticipants ? { getGroupParticipants: input.getGroupParticipants } : {}),
    ...(input.getUserProfileNames ? { getUserProfileNames: input.getUserProfileNames } : {}),
    ...(input.isKnownContact ? { isKnownContact: input.isKnownContact } : {}),
    ...(input.explainPermission ? { explainPermission: input.explainPermission } : {})
  };
}

export function commandHarness(
  plugin: BotPlugin,
  initialConfig: Record<string, unknown> = {},
  identityOverrides: {
    getCurrentBotWid?: (() => Promise<string | undefined>) | undefined;
    resolveIdentityAddress?: ((wid: string) => Promise<StableIdentityAddressResolution>) | undefined;
  } = {}
): {
  router: CommandRouter;
  dataStore: MemoryPluginDataStore;
  config: Record<string, unknown>;
  run(body: string, messageOverrides?: Partial<NormalizedMessage>): Promise<Awaited<ReturnType<CommandRouter['route']>>>;
} {
  const guard = {
    authorize: vi.fn().mockResolvedValue({
      allowed: true,
      unitId: 'scope-1',
      groupId: 'group-1',
      groupWid: 'group@g.us',
      managementMode: 'MANAGE'
    }),
    enforceRateLimit: vi.fn(async (_context: unknown, _metadata: unknown, decision: unknown) => decision)
  };
  const i18n = new I18nService();
  i18n.registerDefaultCatalog(i18n.getDefaultLocale(), plugin.manifest.messageNamespace, plugin.manifest.defaultMessages);
  const router = new Router(guard as never, undefined, false, i18n);
  const dataStore = new MemoryPluginDataStore();
  const ephemeralStore = new MemoryPluginEphemeralStore(plugin.manifest.pluginId);
  let config = { ...initialConfig };
  plugin.registerCommands?.({
    router,
    config: {} as never,
    flowEngine: {} as never,
    queue: { add: vi.fn().mockResolvedValue(undefined) } as never,
    i18n: i18n.host,
    pluginId: plugin.manifest.pluginId,
    manifest: plugin.manifest,
    dataStore,
    ephemeralStore,
    configFor: async () => config,
    enabledFor: async () => true,
    ...{ communityGroupWidForScope: async () => 'community@g.us' },
    communityGroupWidForUnit: async () => 'community@g.us',
    getCurrentBotWid: identityOverrides.getCurrentBotWid ?? (async () => 'bot@mock'),
    resolveIdentityAddress: identityOverrides.resolveIdentityAddress ?? (async (wid) => identityAddressResolution(wid)),
    getGroupInviteCode: async () => 'mock-invite-code',
    setConfig: async (_unitId, patch) => {
      config = deepMerge(config, patch);
    },
    enqueuePluginJob: vi.fn().mockResolvedValue(undefined)
  });
  return {
    router,
    dataStore,
    get config() {
      return config;
    },
    async run(body: string, messageOverrides: Partial<NormalizedMessage> = {}) {
      const message = normalizedMessage({ body, ...messageOverrides });
      const command = parseCommand(body, message.mentions.map((mention) => mention.wid));
      if (!command) {
        throw new Error(`Not a command: ${body}`);
      }
      return router.route({
        message,
        command,
        transport: new MockTransportAdapter(),
        actor: testMessageActor('admin@c.us', ['admin@c.us'], {
          identityId: 'identity-admin'
        })
      });
    }
  };
}

export function normalizedMessage(overrides: Partial<NormalizedMessage> = {}): NormalizedMessage {
  return {
    id: 'msg-1',
    chatId: 'group@g.us',
    authorWid: 'user@c.us',
    senderWid: 'user@c.us',
    fromMe: false,
    timestamp: new Date('2026-06-12T12:00:00Z'),
    type: 'chat',
    body: 'hello',
    hasMedia: false,
    links: [],
    mentions: [],
    context: 'group',
    ...overrides
  };
}

function deepMerge(base: Record<string, unknown>, patch: Record<string, unknown>): Record<string, unknown> {
  const next = { ...base };
  for (const [key, value] of Object.entries(patch)) {
    if (isRecord(value) && isRecord(next[key])) {
      next[key] = deepMerge(next[key], value);
    } else {
      next[key] = value;
    }
  }
  return next;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value && typeof value === 'object' && !Array.isArray(value));
}
