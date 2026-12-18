import { invocationAudience, withInvocationAudience } from './invocationAudience';
import { currentScopeClockContext, withScopeClockContext } from '../../governance/scopes/scopeClockContext';
import { AsyncLocalStorage } from 'node:async_hooks';
import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type { PluginManifest } from '../manifest';
import {
  PluginServiceNotInvokedError,
  pluginServiceMethodKey,
  type PluginServiceCallContext,
  type PluginServiceCallInput,
  type PluginServiceCaller,
  type PluginServiceMethodRegistration,
  type PluginServiceRegistration,
  type PluginServiceRegistryProvider
} from '../pluginServices';
import type { PluginPermissionExplanation } from './pluginRuntimeContext';
import type { AssistantTool } from '../../nlAssistant/tools';
import { requireStableIdentityAddress } from '../../identity/messageActor';
import type { IdentityAddressService } from '../../identity/identityAddressService';

type PluginManagerForServices = {
  profileFor?(unitId: string, chatId?: string | undefined): Promise<string | null>;
  isEnabled(pluginId: string, scopeId: string): Promise<boolean>;
};

interface RegisteredPluginServiceMethod {
  assistantAccess?: (input: PluginServiceCallInput) => Promise<void>;
  memberOffer?: NonNullable<PluginManifest['memberSubscriptions']>[number] | undefined;
  providerPluginId: string;
  serviceId: string;
  availability: 'enabled' | 'installed';
  method: PluginServiceMethodRegistration;
}

type PluginServiceOutcome<T> =
  | { status: 'fulfilled'; value: T }
  | { status: 'rejected'; reason: unknown };

interface PluginServiceCallCancellation {
  signal: AbortSignal;
  cancelled: Promise<{ kind: 'cancelled'; error: Error }>;
  dispose(): void;
}

export interface PluginServiceRegistryDeps {
  conversationPluginId?: string | undefined;
  pluginManager: PluginManagerForServices;
  setMemberBoolean?: ((pluginId: string, scopeId: string, identityId: string, setting: string, value: boolean) => Promise<void>) | undefined;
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
    requiresCurrentManagedGroupMembership?: boolean | undefined;
    currentManagedGroupMembershipMode?: 'effective_scope' | 'current_group' | undefined;
    allowCurrentManagedGroupMember?: boolean | undefined;
  }) => Promise<PluginPermissionExplanation>) | undefined;
}

export class PluginServiceRegistry implements PluginServiceRegistryProvider {
  private readonly reads = new Map<string, AssistantTool>();
  private readonly methods = new Map<string, RegisteredPluginServiceMethod>();
  private readonly serviceOwners = new Map<string, string>();
  private readonly pluginOwnedData = new Map<string, Readonly<NonNullable<PluginManifest['ownedData']>>>();
  private readonly installedJobInvocation = new AsyncLocalStorage<{
    pluginId: string;
    jobName: string;
    active: boolean;
  }>();

  constructor(private readonly deps: PluginServiceRegistryDeps) {}

  register(plugin: { manifest: PluginManifest }, registrations: PluginServiceRegistration[] | void): void {
    for (const offer of plugin.manifest.memberSubscriptions ?? []) {
      const labels = [offer.labelKey, ...(offer.kind === 'internal' ? offer.choices.map(choice => choice.labelKey) : [])];
      if (labels.some(key => !plugin.manifest.defaultMessages[key]?.trim())) throw new Error('Missing subscription label in the provider catalog.');
      if (offer.kind === 'internal' && offer.booleanSetting) {
        const defaults = plugin.manifest.configSchema.parse({});
        if (offer.booleanSetting === 'enabled' || typeof defaults[offer.booleanSetting] !== 'boolean') {
          throw new Error('A member subscription writer must target a boolean preference.');
        }
      }
    }
    this.pluginOwnedData.set(plugin.manifest.pluginId, plugin.manifest.ownedData ?? []);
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

      const memberOffer = plugin.manifest.memberSubscriptions?.find(offer => offer.serviceId === registration.serviceId);
      if (memberOffer && declared.methods.some(d => !registration.methods.some(m => m.name === d.name))) {
        throw new Error('Subscription provider is missing a declared handler.');
      }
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
          memberOffer,
          providerPluginId: plugin.manifest.pluginId,
          serviceId: registration.serviceId,
          availability: declaredMethod.availability ?? 'enabled',
          method: {
            ...method,
            requiredPermissions: [...new Set([...(declaredMethod.requiredPermissions ?? []), ...(method.requiredPermissions ?? [])])],
            timeoutMs: method.timeoutMs ?? declaredMethod.timeoutMs
          }
        });
        if (declaredMethod.assistantRead) {
          const { name, descriptionKey, allowScopeMembers, membership = 'effective_scope' } = declaredMethod.assistantRead;
          const description = plugin.manifest.defaultMessages[descriptionKey];
          const record = this.methods.get(key)!;
          if (!name.startsWith(plugin.manifest.pluginId + '.') || !/^[a-z][a-z0-9.-]{1,62}$/.test(name)
            || this.reads.has(name) || !description?.trim() || !method.assistantSchema || memberOffer
            || record.availability !== 'enabled' || method.access !== 'read'
            || (!allowScopeMembers && !declaredMethod.requiredPermissions?.length)
            || !this.deps.explainPermission) {
            throw new Error(`Invalid assistant read declaration for ${registration.serviceId}.${method.name}`);
          }
          const access = async (input: PluginServiceCallInput) => {
            if (!input.actorIdentityId || (membership === 'current_group' && !input.groupWid && !input.groupId)) {
              throw new Error('A verified requester and applicable group are required.');
            }
            const actorIdentityId = input.actorIdentityId;
            // An explicit denial or revoked membership takes precedence over inherited access.
            const actions = record.method.requiredPermissions?.length
              ? record.method.requiredPermissions : [name];
            for (const action of actions) {
              const permission = await this.deps.explainPermission!({
                actorIdentityId, action, pluginId: record.providerPluginId, scopeId: input.scopeId,
                groupId: input.groupId, groupWid: input.groupWid,
                requiresCurrentManagedGroupMembership: true,
                currentManagedGroupMembershipMode: membership,
                allowCurrentManagedGroupMember: allowScopeMembers
              });
              if (!permission.allowed) throw new Error('Permission denied for this plugin read.');
            }
          };
          record.assistantAccess = access;
          this.reads.set(name, {
            descriptor: {
              name, description, descriptionKey, pluginId: record.providerPluginId,
              inputSchema: method.assistantSchema.input, outputSchema: method.assistantSchema.output,
              mutation: 'none', approval: 'never', dangerous: false
            },
            inputSchema: method.inputSchema,
            outputSchema: method.outputSchema,
            authorize: async (context) => {
              try {
                await access({
                  serviceId: record.serviceId, method: record.method.name, scopeId: context.scopeId,
                  actorIdentityId: requireStableIdentityAddress(context.actor).identityId,
                  groupId: context.groupId, groupWid: context.groupWid
                });
                return { allowed: true, reasons: [] };
              } catch {
                return { allowed: false, reasons: ['Permission denied for this plugin read.'] };
              }
            },
            run: async (context, input) => ({
              content: await withInvocationAudience(context.message?.chatId ? {scopeId: context.scopeId, actorIdentityId: requireStableIdentityAddress(context.actor).identityId,
                surface: context.message.context, chatId: context.message.chatId} : undefined, () => this.invoke(this.conversationCaller(), {
                serviceId: record.serviceId, method: record.method.name, scopeId: context.scopeId,
                actorIdentityId: requireStableIdentityAddress(context.actor).identityId,
                groupId: context.groupId, groupWid: context.groupWid, managementMode: context.managementMode,
                input, signal: context.signal
              }, false))
            })
          });
        }
      }
      if (declared.methods.some(method => method.assistantRead && !registeredMethodNames.has(method.name))) {
        throw new Error(`Missing assistant read handler for ${registration.serviceId}`);
      }
    }

    for (const declared of declaredServices) {
      if (!registeredServiceIds.has(declared.serviceId)) {
        throw new Error(`Plugin ${plugin.manifest.pluginId} declared service ${declared.serviceId} but did not register it.`);
      }
    }
  }

  private conversationCaller(): string {
    if (!this.deps.conversationPluginId) throw new Error('No conversation provider installed.');
    return this.deps.conversationPluginId;
  }

  assistantReads(): AssistantTool[] {
    return [...this.reads.values()];
  }

  forPlugin(pluginId: string): PluginServiceCaller {
    return {
      call: (input) => this.call(pluginId, input)
    };
  }

  async runWithInstalledJob<T>(
    pluginId: string,
    jobName: string,
    run: () => Promise<T>
  ): Promise<T> {
    const invocation = { pluginId, jobName, active: true };
    return this.installedJobInvocation.run(invocation, async () => {
      try {
        return await run();
      } finally {
        invocation.active = false;
      }
    });
  }

  call<Output = unknown>(callerPluginId: string, input: PluginServiceCallInput): Promise<Output> {
    return this.invoke(callerPluginId, input, false);
  }

  callForMember(input: PluginServiceCallInput & { actorIdentityId: string }): Promise<unknown> {
    return this.invoke('core.subscriptions', input, true);
  }

  private async invoke<Output>(
    callerPluginId: string,
    input: PluginServiceCallInput,
    member: boolean
  ): Promise<Output> {
    if (input.unitId) {
      if (input.scopeId && input.scopeId !== input.unitId) throw new PluginServiceNotInvokedError('Conflicting unit identifiers.');
      input = { ...input, scopeId: input.unitId };
    }
    const record = this.resolveCallRecord(input);
    if (member !== Boolean(record.memberOffer)) throw new PluginServiceNotInvokedError('Subscription methods require a member invocation.');
    const label = `${input.serviceId}.${input.method}`;
    const cancellation = this.createCallCancellation(
      record.method.timeoutMs ?? this.deps.defaultTimeoutMs ?? 10000,
      input.signal,
      label
    );
    let handlerEntered = false;
    try {
      if (cancellation.signal.aborted) {
        throw this.cancelledBeforeInvocation(cancellation.signal, label);
      }
      const preparation = settlePluginService(
        this.prepareCall(callerPluginId, input, record, member)
      );
      const preparedFirst = await Promise.race([preparation, cancellation.cancelled]);
      if ('kind' in preparedFirst) {
        // Preparation may own database/client work even though it cannot invoke
        // the provider handler. Let it finish, then report the call as
        // definitely not invoked.
        await preparation;
        throw new PluginServiceNotInvokedError(preparedFirst.error.message, preparedFirst.error);
      }
      if (preparedFirst.status === 'rejected') {
        throw preparedFirst.reason;
      }
      if (cancellation.signal.aborted) {
        throw this.cancelledBeforeInvocation(cancellation.signal, label);
      }
      const { context, parsedInput } = preparedFirst.value;
      const output = await this.withCancellation(
        () => {
          handlerEntered = true;
          return withScopeClockContext({
            ...(context.groupWid ? { groupWid: context.groupWid } : currentScopeClockContext(context.scopeId)),
            scopeId: context.scopeId
          }, () => record.method.handler(parsedInput, {
            ...context,
            signal: cancellation.signal
          }));
        },
        cancellation
      );
      const parsedOutput = record.method.outputSchema.parse(output) as Output;
      await this.audit(record, callerPluginId, input, 'called');
      return parsedOutput;
    } catch (error) {
      if (handlerEntered) {
        await this.audit(record, callerPluginId, input, 'failed', error);
      }
      throw error;
    } finally {
      cancellation.dispose();
    }
  }

  private resolveCallRecord(input: PluginServiceCallInput): RegisteredPluginServiceMethod {
    try {
      if ('actorWid' in input) {
        throw new Error('Plugin service callers must supply only actorIdentityId; actor addresses are platform-owned.');
      }
      const record = this.methods.get(pluginServiceMethodKey(input.serviceId, input.method));
      if (!record) {
        throw new Error(`Unknown plugin service method: ${input.serviceId}.${input.method}`);
      }
      return record;
    } catch (error) {
      if (error instanceof PluginServiceNotInvokedError) {
        throw error;
      }
      throw new PluginServiceNotInvokedError(
        error instanceof Error ? error.message : String(error),
        error
      );
    }
  }

  private async prepareCall(
    callerPluginId: string,
    input: PluginServiceCallInput,
    record: RegisteredPluginServiceMethod,
    member: boolean
  ): Promise<{
    context: PluginServiceCallContext;
    parsedInput: unknown;
  }> {
    try {
      if (
        record.availability !== 'installed'
        && !(await this.deps.pluginManager.isEnabled(record.providerPluginId, input.scopeId))
      ) {
        throw new Error(`Plugin service provider ${record.providerPluginId} is not enabled for scope ${input.scopeId}.`);
      }
      const installedJobInvocation = this.installedJobInvocation.getStore();
      const installedJobCaller = installedJobInvocation?.active === true
        && installedJobInvocation.pluginId === callerPluginId;
      if (
        !member && !installedJobCaller
        && !(await this.deps.pluginManager.isEnabled(callerPluginId, input.scopeId))
      ) {
        throw new Error(`Plugin service caller ${callerPluginId} is not enabled for scope ${input.scopeId}.`);
      }

      const actorAddress = input.actorIdentityId
        ? await this.deps.identityAddresses.resolveStableIdentityById(input.actorIdentityId)
        : undefined;
      if (record.assistantAccess) await record.assistantAccess(input);
      else await this.authorize(record, input);
      const setting = record.memberOffer?.kind === 'internal' && record.method.name === 'set' ? record.memberOffer.booleanSetting : undefined;
      const actorId = input.actorIdentityId;
      if (member && (!actorId || !actorAddress)) throw new Error('A verified member is required.');
      const context: PluginServiceCallContext = {
        unitId: input.scopeId,
        profileId: await this.deps.pluginManager.profileFor?.(input.scopeId, input.groupWid) ?? currentScopeClockContext(input.scopeId).botProfileId,
        invocationAudience: invocationAudience(input.scopeId, input.actorIdentityId),
        callerPluginId,
        ...(member && setting && actorId && this.deps.setMemberBoolean ? {
          setMemberBoolean: (value: boolean) => this.deps.setMemberBoolean!(record.providerPluginId, input.scopeId, actorId, setting, value)
        } : {}),
        callerOwnedData: this.pluginOwnedData.get(callerPluginId) ?? [],
        providerPluginId: record.providerPluginId,
        serviceId: record.serviceId,
        method: record.method.name,
        scopeId: input.scopeId,
        ...(input.actorIdentityId ? { actorIdentityId: input.actorIdentityId } : {}),
        ...(actorAddress ? { actorWid: actorAddress.canonicalWid } : {}),
        ...(input.groupId ? { groupId: input.groupId } : {}),
        ...(input.groupWid ? { groupWid: input.groupWid } : {}),
        ...(input.managementMode ? { managementMode: input.managementMode } : {})
      };
      return {
        context,
        parsedInput: record.method.inputSchema.parse(input.input)
      };
    } catch (error) {
      if (error instanceof PluginServiceNotInvokedError) {
        throw error;
      }
      throw new PluginServiceNotInvokedError(
        error instanceof Error ? error.message : String(error),
        error
      );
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
    const installedJobInvocation = this.installedJobInvocation.getStore();
    const installedJobCaller = installedJobInvocation?.active === true
      && installedJobInvocation.pluginId === callerPluginId;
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
          ...(installedJobCaller
            ? { callerAvailability: 'installed-job', jobName: installedJobInvocation?.jobName }
            : {}),
          ...(error ? { reason: error instanceof Error ? error.message : String(error) } : {})
        }
      });
    } catch (auditError) {
      this.deps.logger.warn({ error: auditError, serviceId: input.serviceId, method: input.method }, 'Plugin service audit failed');
    }
  }

  private createCallCancellation(
    timeoutMs: number,
    signal: AbortSignal | undefined,
    label: string
  ): PluginServiceCallCancellation {
    const controller = new AbortController();
    let resolveCancellation!: (cancellation: { kind: 'cancelled'; error: Error }) => void;
    const cancelled = new Promise<{ kind: 'cancelled'; error: Error }>((resolve) => {
      resolveCancellation = resolve;
    });
    const requestCancellation = (error: Error) => {
      if (controller.signal.aborted) {
        return;
      }
      controller.abort(error);
      resolveCancellation({ kind: 'cancelled', error });
    };
    const timeout = setTimeout(() => {
      const memory = process.memoryUsage();
      this.deps.logger.warn({
        serviceMethod: label,
        timeoutMs,
        rssBytes: memory.rss,
        heapUsedBytes: memory.heapUsed
      }, 'Plugin service deadline reached');
      requestCancellation(new Error(`Plugin service call timed out after ${timeoutMs}ms: ${label}`));
    }, timeoutMs);
    let abortHandler: (() => void) | undefined;
    if (signal) {
      abortHandler = () => requestCancellation(new Error(`Plugin service call aborted: ${label}`));
      if (signal.aborted) {
        abortHandler();
      } else {
        signal.addEventListener('abort', abortHandler, { once: true });
      }
    }
    return {
      signal: controller.signal,
      cancelled,
      dispose: () => {
        clearTimeout(timeout);
        if (signal && abortHandler) {
          signal.removeEventListener('abort', abortHandler);
        }
      }
    };
  }

  private cancelledBeforeInvocation(signal: AbortSignal, label: string): PluginServiceNotInvokedError {
    const error = signal.reason instanceof Error
      ? signal.reason
      : new Error(`Plugin service call aborted: ${label}`);
    return new PluginServiceNotInvokedError(error.message, error);
  }

  private async withCancellation<T>(
    run: () => Promise<T> | T,
    cancellation: PluginServiceCallCancellation
  ): Promise<T> {
    if (cancellation.signal.aborted) {
      throw this.cancelledBeforeInvocation(cancellation.signal, 'provider handler');
    }
    let result: Promise<T> | T;
    try {
      // Invoke synchronously after the abort fence. JavaScript cannot dispatch
      // the deadline timer between this check and entering the handler.
      result = run();
    } catch (reason) {
      throw reason;
    }
    const handler = settlePluginService(Promise.resolve(result));
    const first = await Promise.race([handler, cancellation.cancelled]);
    if ('status' in first) {
      if (first.status === 'rejected') {
        throw first.reason;
      }
      return first.value;
    }

    // A timeout requests cancellation; the handler must still quiesce before
    // the caller can safely retry. If it finished successfully while we were
    // waiting, its successful result is authoritative. Reporting a timeout in
    // that case strands callers after a completed external mutation.
    const settled = await handler;
    if (settled.status === 'rejected') {
      throw settled.reason;
    }
    return settled.value;
  }
}

function settlePluginService<T>(promise: Promise<T>): Promise<PluginServiceOutcome<T>> {
  return promise.then(
    (value): PluginServiceOutcome<T> => ({ status: 'fulfilled', value }),
    (reason: unknown): PluginServiceOutcome<T> => ({ status: 'rejected', reason })
  );
}
