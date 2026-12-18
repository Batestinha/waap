import type { PluginTextVariableSet } from './integration-text';
import type { z } from 'zod';
import type { PluginOwnedDataDeclaration } from './owned-data';

export const PLUGIN_SERVICE_ACCESS = ['read', 'mutation'] as const;
export type PluginServiceAccess = (typeof PLUGIN_SERVICE_ACCESS)[number];

export const PLUGIN_SERVICE_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[0-9]+$/;
export const PLUGIN_SERVICE_METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

export interface PluginAssistantReadDeclaration {
  /** Unique tool name, prefixed with the owning plugin ID. */
  name: string;
  descriptionKey: string;
  /** Effective-scope membership is required. When true it can also grant access. */
  allowScopeMembers: boolean;
  membership?: 'effective_scope' | 'current_group' | undefined;
}

export interface PluginServiceMethodDeclaration {
  name: string;
  access: PluginServiceAccess;
  /**
   * `installed` is reserved for read-only lifecycle invariants that must remain
   * queryable after the provider is disabled (for example, stored ownership).
   */
  availability?: 'enabled' | 'installed' | undefined;
  assistantRead?: PluginAssistantReadDeclaration | undefined;
  description?: string | undefined;
  requiredPermissions?: string[] | undefined;
  timeoutMs?: number | undefined;
}

export interface PluginServiceDeclaration {
  serviceId: string;
  description?: string | undefined;
  methods: PluginServiceMethodDeclaration[];
  /** Core API 0.3.73: template variables this service fills for other plugins' texts (integration-text.ts). */
  textVariableSets?: PluginTextVariableSet[] | undefined;
}

/** Delivery audience bound by the host at the original user invocation. */
export interface PluginInvocationAudience {
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorIdentityId: string;
  surface: 'group' | 'private';
  chatId: string;
}
export interface PluginServiceCallContext {
  readonly invocationAudience?: Readonly<PluginInvocationAudience> | undefined;
  callerPluginId: string;
  /** Available to a declared member setter, scoped to its verified invoker and preference. */
  setMemberBoolean?: ((value: boolean) => Promise<void>) | undefined;
  callerOwnedData?: readonly PluginOwnedDataDeclaration[] | undefined;
  providerPluginId: string;
  serviceId: string;
  method: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorIdentityId?: string | undefined;
  actorWid?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  signal?: AbortSignal | undefined;
}

export interface PluginServiceMethodRegistration<Input = unknown, Output = unknown> {
  name: string;
  access: PluginServiceAccess;
  inputSchema: z.ZodType<Input>;
  outputSchema: z.ZodType<Output>;
  /** JSON Schema for the assistant-facing view of the typed method. */
  assistantSchema?: { input: Record<string, unknown>; output: Record<string, unknown> } | undefined;
  requiredPermissions?: string[] | undefined;
  timeoutMs?: number | undefined;
  handler(input: Input, context: PluginServiceCallContext): Promise<Output> | Output;
}

export interface PluginServiceRegistration {
  serviceId: string;
  methods: PluginServiceMethodRegistration[];
}

export interface PluginServiceCallInput {
  serviceId: string;
  method: string;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId: string;
  actorIdentityId?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  input?: unknown;
  signal?: AbortSignal | undefined;
}

export interface PluginServiceCaller {
  call<Output = unknown>(input: PluginServiceCallInput): Promise<Output>;
}

const NOT_INVOKED = Symbol.for('@waaps/plugin-sdk/service-not-invoked/v1');

/** A service call failed before the provider handler was entered. */
export class PluginServiceNotInvokedError extends Error {
  override readonly name = 'PluginServiceNotInvokedError';
  readonly [NOT_INVOKED] = true;
  readonly cause: unknown;

  constructor(message: string, cause?: unknown) {
    super(message);
    this.cause = cause;
  }
}

export function isPluginServiceNotInvokedError(
  error: unknown
): error is PluginServiceNotInvokedError {
  return error instanceof PluginServiceNotInvokedError || Boolean(error && typeof error === 'object' && NOT_INVOKED in error && (error as Record<symbol, unknown>)[NOT_INVOKED] === true);
}

export interface PluginServiceRegistryProvider {
  forPlugin(pluginId: string): PluginServiceCaller;
  runWithInstalledJob?<T>(pluginId: string, jobName: string, run: () => Promise<T>): Promise<T>;
}

export function pluginServiceMethodKey(serviceId: string, method: string): string {
  return `${serviceId}:${method}`;
}
