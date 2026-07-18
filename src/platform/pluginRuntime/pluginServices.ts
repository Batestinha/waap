import type { z } from 'zod';

export const PLUGIN_SERVICE_ACCESS = ['read', 'mutation'] as const;
export type PluginServiceAccess = (typeof PLUGIN_SERVICE_ACCESS)[number];

export const PLUGIN_SERVICE_ID_PATTERN = /^[a-z][a-z0-9-]*(\.[a-z][a-z0-9-]*)+\.v[0-9]+$/;
export const PLUGIN_SERVICE_METHOD_PATTERN = /^[A-Za-z][A-Za-z0-9_.-]*$/;

export interface PluginServiceMethodDeclaration {
  name: string;
  access: PluginServiceAccess;
  description?: string | undefined;
  requiredPermissions?: string[] | undefined;
  timeoutMs?: number | undefined;
}

export interface PluginServiceDeclaration {
  serviceId: string;
  description?: string | undefined;
  methods: PluginServiceMethodDeclaration[];
}

export interface PluginServiceCallContext {
  callerPluginId: string;
  providerPluginId: string;
  serviceId: string;
  method: string;
  scopeId: string;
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
  scopeId: string;
  actorWid?: string | undefined;
  groupId?: string | undefined;
  groupWid?: string | undefined;
  managementMode?: 'OBSERVE' | 'ASSIST' | 'MANAGE' | undefined;
  input?: unknown;
  signal?: AbortSignal | undefined;
}

export interface PluginServiceCaller {
  call<Output = unknown>(input: PluginServiceCallInput): Promise<Output>;
}

export interface PluginServiceRegistryProvider {
  forPlugin(pluginId: string): PluginServiceCaller;
}

export function pluginServiceMethodKey(serviceId: string, method: string): string {
  return `${serviceId}:${method}`;
}
