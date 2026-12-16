import { z } from 'zod';
import { compareSemver } from './semver';

export const environments = ['background','console','integration','self','private','group','community'] as const;
export type Environment = typeof environments[number];
export const executionSchema = z.object({
  version: z.literal(1),
  environments: z.array(z.enum(environments)).nonempty().refine(a => new Set(a).size === a.length, 'Duplicate execution environment')
}).strict();
export interface ExecutionDeclaration { version: 1; environments: Environment[] }

export function validateExecution(value: { kind?: string | undefined; coreApiRange: string; execution?: ExecutionDeclaration | undefined }) {
  if (value.kind !== undefined && value.kind !== 'managed_group' && value.kind !== 'bot') throw new Error('Invalid plugin kind');
  if (value.kind === 'managed_group' && value.execution) throw new Error('Use kind bot for explicit environments.');
  if (value.kind !== 'bot' && !value.execution) return;
  executionSchema.parse(value.execution);
  const minimum = value.coreApiRange.replace(/^(?:>=|~|\^)/, '');
  if (minimum === '*' || compareSemver(minimum, '0.3.98') < 0) throw new Error('Execution v1 requires minimum Core API 0.3.98.');
}

export type StoredValue = null | boolean | number | string | StoredValue[] | { [key: string]: StoredValue };
export interface BotExecutionContext {
  version: 1;
  botId: string;
  profileId: string;
  unitId: string;
  environment: Environment;
  /** A verified actor is absent on background invocations. */
  actorId?: string;
  conversation?: { id: string; messageId: string; text: string; replyTo?: string };
  origin?: { conversationId: string; workflowId: string };
  capabilities: readonly string[];
  config: unknown;
  storage: {
    read(key: string): Promise<StoredValue | undefined>;
    write(key: string, value: StoredValue): Promise<void>;
    remove(key: string): Promise<void>;
  };
  t(key: string, values?: Record<string, string>): string;
}
export interface BotResult {
  reply?: string;
  /** Accept a quoted answer to this self-chat prompt for up to 30 minutes. */
  expectReply?: boolean;
  /** In a group reply, replace {continuation} with a one-use private command for this actor. */
  continuePrivatelyWith?: string;
}
export interface BotHandler {
  onExecution?(context: BotExecutionContext): Promise<BotResult | void>;
}
