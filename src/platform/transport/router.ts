import type { TransportAdapter, TransportEventHandlers } from './transportTypes';
import {
  OPTIONAL_TRANSPORT_METHOD_NAME_SET,
  TRANSPORT_METHOD_NAME_SET,
  type TransportMethodName,
  type TransportProviderId
} from './capabilities';

export type TransportProviderEventMode = 'full' | 'silent';

export interface TransportProviderBinding {
  id: TransportProviderId;
  adapter: TransportAdapter;
  capabilities: ReadonlySet<TransportMethodName>;
  eventMode?: TransportProviderEventMode | undefined;
}

export class TransportCapabilityError extends Error {
  constructor(
    readonly methodName: TransportMethodName,
    readonly providerIds: readonly TransportProviderId[]
  ) {
    super(`No configured WhatsApp transport provider supports ${methodName}.`);
    this.name = 'TransportCapabilityError';
  }
}

export function createTransportRouter(providers: readonly TransportProviderBinding[]): TransportAdapter {
  const core = new TransportRouterCore(providers);
  return new Proxy(core, {
    get(target, property, receiver) {
      if (typeof property !== 'string') {
        return Reflect.get(target, property, receiver);
      }
      if (property in target) {
        return Reflect.get(target, property, receiver);
      }
      if (!TRANSPORT_METHOD_NAME_SET.has(property as TransportMethodName)) {
        return undefined;
      }
      const methodName = property as TransportMethodName;
      if (OPTIONAL_TRANSPORT_METHOD_NAME_SET.has(methodName) && !target.hasProviderFor(methodName)) {
        return undefined;
      }
      return (...args: unknown[]) => Promise.resolve().then(() => target.invoke(methodName, args));
    }
  }) as unknown as TransportAdapter;
}

class TransportRouterCore {
  private readonly providers: readonly TransportProviderBinding[];
  private startedProviders: TransportProviderBinding[] = [];

  constructor(providers: readonly TransportProviderBinding[]) {
    if (providers.length === 0) {
      throw new Error('At least one WhatsApp transport provider is required.');
    }
    this.providers = providers;
  }

  async start(handlers: TransportEventHandlers): Promise<void> {
    const started: TransportProviderBinding[] = [];
    try {
      for (const [index, provider] of this.providers.entries()) {
        if (!provider.capabilities.has('start')) {
          continue;
        }
        await provider.adapter.start(provider.eventMode === 'silent' || (index > 0 && provider.eventMode !== 'full') ? {} : handlers);
        started.push(provider);
      }
      this.startedProviders = started;
    } catch (error) {
      await this.stopStartedProviders(started);
      throw error;
    }
  }

  async stop(): Promise<void> {
    const providers = this.startedProviders.length > 0
      ? [...this.startedProviders].reverse()
      : [...this.providers].reverse();
    await this.stopStartedProviders(providers);
    this.startedProviders = [];
  }

  hasProviderFor(methodName: TransportMethodName): boolean {
    return this.providerFor(methodName) !== undefined;
  }

  invoke(methodName: TransportMethodName, args: readonly unknown[]): unknown {
    if (methodName === 'start') {
      return this.start(args[0] as TransportEventHandlers);
    }
    if (methodName === 'stop') {
      return this.stop();
    }
    const provider = this.providerFor(methodName);
    if (!provider) {
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    const method = provider.adapter[methodName];
    if (typeof method !== 'function') {
      throw new TransportCapabilityError(methodName, this.providers.map((entry) => entry.id));
    }
    return Reflect.apply(method, provider.adapter, args);
  }

  private providerFor(methodName: TransportMethodName): TransportProviderBinding | undefined {
    return this.providers.find((provider) => {
      if (!provider.capabilities.has(methodName)) {
        return false;
      }
      if (methodName === 'start' || methodName === 'stop') {
        return true;
      }
      return typeof provider.adapter[methodName] === 'function';
    });
  }

  private async stopStartedProviders(providers: readonly TransportProviderBinding[]): Promise<void> {
    for (const provider of providers) {
      if (!provider.capabilities.has('stop')) {
        continue;
      }
      await provider.adapter.stop();
    }
  }
}
