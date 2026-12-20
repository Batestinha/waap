import type { z } from 'zod';

export const PLUGIN_EXTERNAL_ACTION_ACCESS = ['read', 'mutation'] as const;
export const PLUGIN_EXTERNAL_ACTION_BINDINGS = ['account', 'unit'] as const;

export const PLUGIN_EXTERNAL_ACTION_ID_PATTERN = /^[a-z][a-z0-9-]*(?:\.[A-Za-z][A-Za-z0-9-]*)+$/;

export type PluginExternalActionAccess = (typeof PLUGIN_EXTERNAL_ACTION_ACCESS)[number];
export type PluginExternalActionBinding = (typeof PLUGIN_EXTERNAL_ACTION_BINDINGS)[number];

export interface PluginExternalActionDeclaration {
  actionId: string;
  access: PluginExternalActionAccess;
  binding: PluginExternalActionBinding;
  description?: string | undefined;
  timeoutMs?: number | undefined;
}

export interface PluginExternalActionCallContext {
  pluginId: string;
  actionId: string;
  access: PluginExternalActionAccess;
  binding: PluginExternalActionBinding;
  profileId?: string | undefined;
  unitId?: string | undefined;
  signal: AbortSignal;
}

export interface PluginExternalActionRegistration<Input = unknown, Output = unknown> {
  actionId: string;
  inputSchema: z.ZodType<Input>;
  outputSchema: z.ZodType<Output>;
  resolveUnitId?: ((input: Input) => string | undefined | Promise<string | undefined>) | undefined;
  handler(input: Input, context: PluginExternalActionCallContext): Promise<Output> | Output;
}
