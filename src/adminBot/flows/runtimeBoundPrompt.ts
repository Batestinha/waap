import { Buffer } from 'node:buffer';
import { z } from 'zod';

const RUNTIME_BOUND_PROMPT_PREFIX = 'runtime-bound:v1:';

const runtimeBoundPromptSubjectSchema = z.object({
  version: z.literal(1),
  runtimeBindingId: z.string().min(1),
  subjectType: z.string().min(1),
  reconciliation: z.enum(['generic', 'local'])
});

export type RuntimeBoundPromptSubject = z.infer<typeof runtimeBoundPromptSubjectSchema>;

export function runtimeBoundPromptSubjectType(input: {
  runtimeBindingId: string;
  subjectType: string;
  reconciliation?: RuntimeBoundPromptSubject['reconciliation'] | undefined;
}): string {
  const subject = runtimeBoundPromptSubjectSchema.parse({
    version: 1,
    runtimeBindingId: input.runtimeBindingId,
    subjectType: input.subjectType,
    reconciliation: input.reconciliation ?? 'generic'
  });
  return `${RUNTIME_BOUND_PROMPT_PREFIX}${Buffer.from(JSON.stringify(subject), 'utf8').toString('base64url')}`;
}

export function parseRuntimeBoundPromptSubjectType(
  value: string | null | undefined
): RuntimeBoundPromptSubject | undefined {
  if (!value?.startsWith(RUNTIME_BOUND_PROMPT_PREFIX)) {
    return undefined;
  }
  try {
    const encoded = value.slice(RUNTIME_BOUND_PROMPT_PREFIX.length);
    const decoded = JSON.parse(Buffer.from(encoded, 'base64url').toString('utf8')) as unknown;
    const parsed = runtimeBoundPromptSubjectSchema.safeParse(decoded);
    return parsed.success ? parsed.data : undefined;
  } catch {
    return undefined;
  }
}

export function promptSubjectBelongsToRuntime(
  subjectType: string | null | undefined,
  runtimeBindingId: string | undefined
): boolean {
  if (!subjectType?.startsWith(RUNTIME_BOUND_PROMPT_PREFIX)) {
    return true;
  }
  const owner = parseRuntimeBoundPromptSubjectType(subjectType);
  return Boolean(owner && (!runtimeBindingId || owner.runtimeBindingId === runtimeBindingId));
}

export function promptUsesLocalReconciliation(subjectType: string | null | undefined): boolean {
  return parseRuntimeBoundPromptSubjectType(subjectType)?.reconciliation === 'local';
}
