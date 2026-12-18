import type { z } from 'zod';

export const PLUGIN_EXTERNAL_ACTION_ACCESS = ['read', 'mutation'] as const;
export const PLUGIN_EXTERNAL_ACTION_SCOPES = ['account', 'scope'] as const;

export const PLUGIN_EXTERNAL_ACTION_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/;

export type PluginExternalActionAccess = (typeof PLUGIN_EXTERNAL_ACTION_ACCESS)[number];
export type PluginExternalActionScope = (typeof PLUGIN_EXTERNAL_ACTION_SCOPES)[number];

export interface PluginExternalActionDeclaration {
  actionId: string;
  access: PluginExternalActionAccess;
  scope: PluginExternalActionScope;
  description?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface PluginExternalActionCallContext {
  pluginId: string;
  actionId: string;
  access: PluginExternalActionAccess;
  scope: PluginExternalActionScope;
  unitId?: string | undefined;
  profileId?: string | undefined;
  /** @deprecated Use unitId for data and profileId for settings. */
  scopeId?: string | undefined;
  signal: AbortSignal;
}

export interface PluginExternalActionRegistration<Input = unknown, Output = unknown> {
  actionId: string;
  inputSchema: z.ZodType<Input>;
  outputSchema: z.ZodType<Output>;
  resolveScopeId?: ((input: Input) => string | undefined | Promise<string | undefined>) | undefined;
  handler(input: Input, context: PluginExternalActionCallContext): Promise<Output> | Output;
}
