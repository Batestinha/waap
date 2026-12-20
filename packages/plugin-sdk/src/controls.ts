import type { ActionDescriptor, ControlDescriptor } from './controls-types';
import { z } from 'zod';

export const workspaceCapabilityOptionsSchema = z.object({
  schemaVersion: z.literal(1),
  accountId: z.string().min(1).max(255),
  installationId: z.string().min(1).max(255),
  baseUrl: z.string().url(),
  capturedAt: z.string().datetime(),
  options: z.array(z.object({
    value: z.string().min(1).max(160), label: z.string().min(1).max(512),
    reference: z.string().max(160), searchText: z.string().max(2048)
  }).strict()).max(256)
}).strict();

/** Root plugin records are shared, so both authority bindings belong in the key. */
export function workspaceCapabilityOptionsKey(accountId: string, installationId: string): string {
  return `capability-options:v1:${encodeURIComponent(accountId)}:${encodeURIComponent(installationId)}`;
}

export function defineControl(input: ControlDescriptor): ControlDescriptor {
  validateDescriptor(input);
  return input;
}

export function defineAction(input: ActionDescriptor): ActionDescriptor {
  if (!input.inputSchema) {
    throw new Error(`Catalog action ${input.id} must declare inputSchema.`);
  }
  if (input.dangerous && !input.confirmation?.required) {
    throw new Error(`Dangerous catalog action ${input.id} must require confirmation.`);
  }
  return input;
}

function validateDescriptor(input: ControlDescriptor): void {
  if (input.visibility === 'internal' && !input.internalReason) {
    throw new Error(`Internal control ${input.id} must explain why it is internal.`);
  }
  if (input.dangerous && !input.confirmation?.required) {
    throw new Error(`Dangerous control ${input.id} must require confirmation.`);
  }
  if (input.configurable && !input.auditAction && !input.auditExemptReason) {
    throw new Error(`Mutating control ${input.id} must declare auditAction or auditExemptReason.`);
  }
  if (input.storage.kind === 'plugin-profile-config' && !input.ui.helpText?.trim()) {
    throw new Error(`Plugin control ${input.id} must declare ui.helpText for operator-console tooltips.`);
  }
  if (looksSensitive(input.id) && !input.sensitivity.sensitive) {
    throw new Error(`Secret-like control ${input.id} must be marked sensitive.`);
  }
  if (input.schema.type === 'enum' && (!input.schema.enum?.length || input.schema.enum.some((option) => !option.label))) {
    throw new Error(`Enum control ${input.id} must declare labeled options.`);
  }
  if (input.ui.widget === 'builder' && !input.ui.builderId) {
    throw new Error(`Builder control ${input.id} must declare ui.builderId.`);
  }
  if (input.ui.templateDialect && input.ui.widget !== 'localized-text' && input.schema.type !== 'string'
    && !(input.schema.type === 'array' && input.schema.items?.type === 'string')) {
    throw new Error(`Template control ${input.id} must use a string or string-array schema.`);
  }
  if (input.ui.templateActivation && !['conditional-presence-v1', 'conditional-values-v2'].includes(input.ui.templateDialect ?? '')) {
    throw new Error(`Template activation mode on ${input.id} requires the conditional template dialect.`);
  }
  if (input.ui.templateDialect === 'conditional-presence-v1' || input.ui.templateDialect === 'conditional-values-v2') {
    if (!input.ui.templateConditionVariables?.length) {
      throw new Error(`Conditional template control ${input.id} must declare condition variables.`);
    }
    if (!input.ui.templateEmptyResult) {
      throw new Error(`Conditional template control ${input.id} must declare its empty-result policy.`);
    }
  }
  for (const variables of [input.ui.templateVariables, input.ui.templateConditionVariables]) {
    if (variables && new Set(variables.map((variable) => variable.token)).size !== variables.length) {
      throw new Error(`Template control ${input.id} must declare unique template variable tokens.`);
    }
  }
  if ((input.ui.templateMentions || input.ui.templateDefaultFragment) && input.ui.templateDialect !== 'conditional-values-v2') {
    throw new Error(`Mention and default fragments on ${input.id} require conditional-values-v2.`);
  }
  if (
    (input.schema.unit === 'port' || input.schema.unit === 'milliseconds' || input.schema.unit === 'seconds' || input.schema.unit === 'minutes' || input.schema.unit === 'days' || input.schema.unit === 'bytes') &&
    (input.schema.min === undefined || input.schema.max === undefined)
  ) {
    throw new Error(`Numeric unit control ${input.id} must declare bounds.`);
  }
}

function looksSensitive(id: string): boolean {
  if (/SECRET_PROVIDER/i.test(id)) {
    return false;
  }
  return /TOKEN|SECRET|PASSWORD|KEY|DATABASE_URL|REDIS_URL|VAULT_TOKEN/i.test(id);
}
