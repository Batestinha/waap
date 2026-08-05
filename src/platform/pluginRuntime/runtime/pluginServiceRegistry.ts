import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type { PluginManifest } from '../manifest';
import {
  pluginServiceMethodKey,
  type PluginServiceCallContext,
  type PluginServiceCallInput,
  type PluginServiceCaller,
  type PluginServiceMethodRegistration,
  type PluginServiceRegistration,
  type PluginServiceRegistryProvider
} from '../pluginServices';
import type { PluginPermissionExplanation } from './pluginRuntimeContext';
import type { IdentityAddressService } from '../../identity/identityAddressService';

type PluginManagerForServices = {
  isEnabled(pluginId: string, scopeId: string): Promise<boolean>;
};

interface RegisteredPluginServiceMethod {
  providerPluginId: string;
  serviceId: string;
  availability: 'enabled' | 'installed';
  method: PluginServiceMethodRegistration;
}

export interface PluginServiceRegistryDeps {
  pluginManager: PluginManagerForServices;
  identityAddresses: Pick<IdentityAddressService, 'resolveStableIdentityById'>;
  audit: AuditLogger;
  logger: Logger;
  defaultTimeoutMs?: number | undefined;
  explainPermission?: ((input: {
    actorIdentityId: string;
    action: string;
    scopeId: string;
    pluginId?: string | undefined;
    groupId?: string | undefined;
    groupWid?: string | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
}

export class PluginServiceRegistry implements PluginServiceRegistryProvider {
  private readonly methods = new Map<string, RegisteredPluginServiceMethod>();
  private readonly serviceOwners = new Map<string, string>();

  constructor(private readonly deps: PluginServiceRegistryDeps) {}

  register(plugin: { manifest: PluginManifest }, registrations: PluginServiceRegistration[] | void): void {
    const declaredServices = plugin.manifest.services ?? [];
    const declaredById = new Map(declaredServices.map((service) => [service.serviceId, service]));
    const runtimeServices = registrations ?? [];

    if (declaredServices.length > 0 && runtimeServices.length === 0) {
      throw new Error(`Plugin ${plugin.manifest.pluginId} declares services but did not register them.`);
    }

    const registeredServiceIds = new Set<string>();
    for (const registration of runtimeServices) {
      const declared = declaredById.get(registration.serviceId);
      if (!declared) {
        throw new Error(`Plugin ${plugin.manifest.pluginId} registered undeclared service ${registration.serviceId}.`);
      }
      if (registeredServiceIds.has(registration.serviceId)) {
        throw new Error(`Plugin ${plugin.manifest.pluginId} registered duplicate service ${registration.serviceId}.`);
      }
      registeredServiceIds.add(registration.serviceId);

      const existingOwner = this.serviceOwners.get(registration.serviceId);
      if (existingOwner && existingOwner !== plugin.manifest.pluginId) {
        throw new Error(`Service ${registration.serviceId} is already registered by ${existingOwner}.`);
      }
      this.serviceOwners.set(registration.serviceId, plugin.manifest.pluginId);

      const declaredMethods = new Map(declared.methods.map((method) => [method.name, method]));
      const registeredMethodNames = new Set<string>();
      for (const method of registration.methods) {
        const declaredMethod = declaredMethods.get(method.name);
        if (!declaredMethod) {
          throw new Error(`Plugin ${plugin.manifest.pluginId} registered undeclared service method ${registration.serviceId}.${method.name}.`);
        }
        if (declaredMethod.access !== method.access) {
          throw new Error(`Service method access mismatch for ${registration.serviceId}.${method.name}.`);
        }
        if (registeredMethodNames.has(method.name)) {
          throw new Error(`Plugin ${plugin.manifest.pluginId} registered duplicate service method ${registration.serviceId}.${method.name}.`);
        }
        registeredMethodNames.add(method.name);
        const key = pluginServiceMethodKey(registration.serviceId, method.name);
        if (this.methods.has(key)) {
          throw new Error(`Service method ${registration.serviceId}.${method.name} is already registered.`);
        }
        this.methods.set(key, {
          providerPluginId: plugin.manifest.pluginId,
          serviceId: registration.serviceId,
          availability: declaredMethod.availability ?? 'enabled',
          method: {
            ...method,
            requiredPermissions: method.requiredPermissions ?? declaredMethod.requiredPermissions ?? [],
            timeoutMs: method.timeoutMs ?? declaredMethod.timeoutMs
          }
        });
      }
    }

    for (const declared of declaredServices) {
      if (!registeredServiceIds.has(declared.serviceId)) {
        throw new Error(`Plugin ${plugin.manifest.pluginId} declared service ${declared.serviceId} but did not register it.`);
      }
    }
  }

  forPlugin(pluginId: string): PluginServiceCaller {
    return {
      call: (input) => this.call(pluginId, input)
    };
  }

  async call<Output = unknown>(callerPluginId: string, input: PluginServiceCallInput): Promise<Output> {
    if ('actorWid' in input) {
      throw new Error('Plugin service callers must supply only actorIdentityId; actor addresses are platform-owned.');
    }
    const record = this.methods.get(pluginServiceMethodKey(input.serviceId, input.method));
    if (!record) {
      throw new Error(`Unknown plugin service method: ${input.serviceId}.${input.method}`);
    }
    if (
      record.availability !== 'installed'
      && !(await this.deps.pluginManager.isEnabled(record.providerPluginId, input.scopeId))
    ) {
      throw new Error(`Plugin service provider ${record.providerPluginId} is not enabled for scope ${input.scopeId}.`);
    }
    if (!(await this.deps.pluginManager.isEnabled(callerPluginId, input.scopeId))) {
      throw new Error(`Plugin service caller ${callerPluginId} is not enabled for scope ${input.scopeId}.`);
    }

    const actorAddress = input.actorIdentityId
      ? await this.deps.identityAddresses.resolveStableIdentityById(input.actorIdentityId)
      : undefined;
    await this.authorize(record, input);
    const context: PluginServiceCallContext = {
      callerPluginId,
      providerPluginId: record.providerPluginId,
      serviceId: record.serviceId,
      method: record.method.name,
      scopeId: input.scopeId,
      ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
      ...(actorAddress ? { actorWid: actorAddress.canonicalWid } : {}),
      ...(input.groupId ? { groupId: input.groupId } : {}),
      ...(input.groupWid ? { groupWid: input.groupWid } : {}),
      ...(input.managementMode ? { managementMode: input.managementMode } : {}),
      ...(input.signal ? { signal: input.signal } : {})
    };
    const parsedInput = record.method.inputSchema.parse(input.input);
    try {
      const output = await this.withTimeout(
        () => Promise.resolve(record.method.handler(parsedInput, context)),
        record.method.timeoutMs ?? this.deps.defaultTimeoutMs ?? 10000,
        input.signal,
        `${input.serviceId}.${input.method}`
      );
      const parsedOutput = record.method.outputSchema.parse(output) as Output;
      await this.audit(record, callerPluginId, input, 'called');
      return parsedOutput;
    } catch (error) {
      await this.audit(record, callerPluginId, input, 'failed', error);
      throw error;
    }
  }

  private async authorize(record: RegisteredPluginServiceMethod, input: PluginServiceCallInput): Promise<void> {
    const requiredPermissions = record.method.requiredPermissions ?? [];
    if (requiredPermissions.length === 0) {
      return;
    }
    if (!this.deps.explainPermission) {
      throw new Error(`Service method ${input.serviceId}.${input.method} requires permissions but no permission engine is available.`);
    }
    if (!input.actorIdentityId) {
      throw new Error(`Service method ${input.serviceId}.${input.method} requires an actor.`);
    }
    for (const action of requiredPermissions) {
      const explanation = await this.deps.explainPermission({
        actorIdentityId: input.actorIdentityId,
        action,
        scopeId: input.scopeId,
        pluginId: record.providerPluginId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {})
      });
      if (!explanation.allowed) {
        throw new Error(`Permission denied for service method ${input.serviceId}.${input.method}: ${action}`);
      }
    }
  }

  private async audit(
    record: RegisteredPluginServiceMethod,
    callerPluginId: string,
    input: PluginServiceCallInput,
    status: 'called' | 'failed',
    error?: unknown
  ): Promise<void> {
    if (record.method.access !== 'mutation' && status === 'called') {
      return;
    }
    const action = status === 'called' ? 'plugin.service.called' : 'plugin.service.failed';
    try {
      await this.deps.audit.record({
        ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
        scopeId: input.scopeId,
        ...(input.groupId ? { groupId: input.groupId } : {}),
        action,
        targetJson: {
          callerPluginId,
          providerPluginId: record.providerPluginId,
          serviceId: input.serviceId,
          method: input.method
        },
        metadataJson: {
          access: record.method.access,
          status,
          ...(error ? { reason: error instanceof Error ? error.message : String(error) } : {})
        }
      });
    } catch (auditError) {
      this.deps.logger.warn({ error: auditError, serviceId: input.serviceId, method: input.method }, 'Plugin service audit failed');
    }
  }

  private async withTimeout<T>(
    run: () => Promise<T>,
    timeoutMs: number,
    signal: AbortSignal | undefined,
    label: string
  ): Promise<T> {
    if (signal?.aborted) {
      throw new Error(`Plugin service call aborted: ${label}`);
    }
    let timeout: ReturnType<typeof setTimeout> | undefined;
    let abortHandler: (() => void) | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<T>((_, reject) => {
          timeout = setTimeout(() => reject(new Error(`Plugin service call timed out after ${timeoutMs}ms: ${label}`)), timeoutMs);
          if (signal) {
            abortHandler = () => reject(new Error(`Plugin service call aborted: ${label}`));
            signal.addEventListener('abort', abortHandler, { once: true });
          }
        })
      ]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
      if (signal && abortHandler) {
        signal.removeEventListener('abort', abortHandler);
      }
    }
  }
}
