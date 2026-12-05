import { withScopeClockContext } from '../../governance/scopes/scopeClockContext';
import type { Logger } from 'pino';
import type { AuditLogger } from '../../audit/auditLog';
import type { PluginManifest } from '../manifest';
import type {
  PluginExternalActionDeclaration,
  PluginExternalActionRegistration
} from '../pluginExternalActions';

type PluginManagerForExternalActions = {
  isEnabled(pluginId: string, scopeId: string): Promise<boolean>;
};

interface RegisteredPluginExternalAction {
  pluginId: string;
  declaration: PluginExternalActionDeclaration;
  registration: PluginExternalActionRegistration;
}

export interface PluginExternalActionRegistryDeps {
  pluginManager: PluginManagerForExternalActions;
  isPluginLoaded(pluginId: string): boolean;
  audit: AuditLogger;
  logger: Logger;
  defaultTimeoutMs?: number | undefined;
}

export class PluginExternalActionRegistry {
  private readonly actions = new Map<string, RegisteredPluginExternalAction>();

  constructor(private readonly deps: PluginExternalActionRegistryDeps) {}

  register(
    plugin: { manifest: PluginManifest },
    registrations: PluginExternalActionRegistration[] | void
  ): void {
    const pluginId = plugin.manifest.pluginId;
    if (!this.deps.isPluginLoaded(pluginId)) {
      throw new Error(`Cannot register external actions for unloaded plugin ${pluginId}.`);
    }

    const declarations = plugin.manifest.externalActions ?? [];
    const declarationsById = new Map(declarations.map((declaration) => [declaration.actionId, declaration]));
    const runtimeActions = registrations ?? [];
    if (declarations.length > 0 && runtimeActions.length === 0) {
      throw new Error(`Plugin ${pluginId} declares external actions but did not register them.`);
    }

    const registeredActionIds = new Set<string>();
    for (const registration of runtimeActions) {
      const declaration = declarationsById.get(registration.actionId);
      if (!declaration) {
        throw new Error(`Plugin ${pluginId} registered undeclared external action ${registration.actionId}.`);
      }
      if (registeredActionIds.has(registration.actionId)) {
        throw new Error(`Plugin ${pluginId} registered duplicate external action ${registration.actionId}.`);
      }
      if (declaration.scope === 'scope' && !registration.resolveScopeId) {
        throw new Error(`Scoped external action ${registration.actionId} must register resolveScopeId.`);
      }
      if (declaration.scope === 'account' && registration.resolveScopeId) {
        throw new Error(`Account external action ${registration.actionId} cannot register resolveScopeId.`);
      }
      const existing = this.actions.get(registration.actionId);
      if (existing) {
        throw new Error(
          `External action ${registration.actionId} is already registered by ${existing.pluginId}.`
        );
      }
      registeredActionIds.add(registration.actionId);
      this.actions.set(registration.actionId, {
        pluginId,
        declaration,
        registration
      });
    }

    for (const declaration of declarations) {
      if (!registeredActionIds.has(declaration.actionId)) {
        throw new Error(
          `Plugin ${pluginId} declared external action ${declaration.actionId} but did not register it.`
        );
      }
    }
  }

  handles(actionId: string): boolean {
    return this.actions.has(actionId);
  }

  async execute(actionId: string, body: unknown): Promise<unknown> {
    const record = this.actions.get(actionId);
    if (!record || !this.deps.isPluginLoaded(record.pluginId)) {
      throw externalActionError(404, `Unknown plugin external action: ${actionId}`);
    }

    let scopeId: string | undefined;
    try {
      const parsedInput = parseInput(record, body);
      scopeId = await this.resolveScopeId(record, parsedInput);
      if (scopeId && !(await this.deps.pluginManager.isEnabled(record.pluginId, scopeId))) {
        throw externalActionError(
          403,
          `Plugin ${record.pluginId} is not enabled for scope ${scopeId}.`
        );
      }

      const controller = new AbortController();
      const output = await this.withTimeout(
        () => withScopeClockContext({ scopeId }, () => Promise.resolve(record.registration.handler(parsedInput, {
          pluginId: record.pluginId,
          actionId,
          access: record.declaration.access,
          scope: record.declaration.scope,
          ...(scopeId ? { scopeId } : {}),
          signal: controller.signal
        }))),
        record.declaration.timeoutMs ?? this.deps.defaultTimeoutMs ?? 10_000,
        actionId,
        controller
      );
      const parsedOutput = parseOutput(record, output);
      await this.audit(record, scopeId, 'called');
      return parsedOutput;
    } catch (error) {
      await this.audit(record, scopeId, 'failed', error);
      throw error;
    }
  }

  private async resolveScopeId(
    record: RegisteredPluginExternalAction,
    input: unknown
  ): Promise<string | undefined> {
    if (record.declaration.scope === 'account') {
      return undefined;
    }
    const value = await record.registration.resolveScopeId?.(input);
    if (typeof value !== 'string' || !value.trim()) {
      throw externalActionError(400, `External action ${record.declaration.actionId} requires a scopeId.`);
    }
    return value.trim();
  }

  private async audit(
    record: RegisteredPluginExternalAction,
    scopeId: string | undefined,
    status: 'called' | 'failed',
    error?: unknown
  ): Promise<void> {
    if (record.declaration.access !== 'mutation' && status === 'called') {
      return;
    }
    try {
      await this.deps.audit.record({
        ...(scopeId ? { scopeId } : {}),
        action: status === 'called' ? 'plugin.externalAction.called' : 'plugin.externalAction.failed',
        targetJson: {
          pluginId: record.pluginId,
          actionId: record.declaration.actionId
        },
        metadataJson: {
          access: record.declaration.access,
          scope: record.declaration.scope,
          // A timed-out handler may still finish, so the audit does not record it as a plain failure.
          status: status === 'failed' && (error as { timedOut?: unknown } | undefined)?.timedOut === true ? 'timed_out' : status,
          ...(error ? { reason: error instanceof Error ? error.message : String(error) } : {})
        }
      });
    } catch (auditError) {
      this.deps.logger.warn({
        error: auditError,
        pluginId: record.pluginId,
        actionId: record.declaration.actionId
      }, 'Plugin external action audit failed');
    }
  }

  private async withTimeout<T>(
    run: () => Promise<T>,
    timeoutMs: number,
    actionId: string,
    controller: AbortController
  ): Promise<T> {
    let timeout: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        run(),
        new Promise<T>((_, reject) => {
          timeout = setTimeout(() => {
            controller.abort();
            // The handler is only signalled, not stopped: a change it was making may still complete.
            reject(Object.assign(externalActionError(
              504,
              `Plugin external action ${actionId} did not finish within ${timeoutMs}ms. It may still be running and `
                + 'finish later: check its result before trying it again.'
            ), { timedOut: true }));
          }, timeoutMs);
        })
      ]);
    } finally {
      if (timeout) {
        clearTimeout(timeout);
      }
    }
  }
}

function parseInput(record: RegisteredPluginExternalAction, body: unknown): unknown {
  const parsed = record.registration.inputSchema.safeParse(body);
  if (!parsed.success) {
    throw externalActionError(400, `Invalid input for plugin external action ${record.declaration.actionId}.`);
  }
  return parsed.data;
}

function parseOutput(record: RegisteredPluginExternalAction, output: unknown): unknown {
  const parsed = record.registration.outputSchema.safeParse(output);
  if (!parsed.success) {
    throw externalActionError(500, `Invalid output from plugin external action ${record.declaration.actionId}.`);
  }
  return parsed.data;
}

function externalActionError(statusCode: number, message: string): Error & { statusCode: number } {
  return Object.assign(new Error(message), { statusCode });
}
