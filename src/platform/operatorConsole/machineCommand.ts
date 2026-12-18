import { z } from 'zod';

const pluginId = z.string().regex(/^[a-z0-9][a-z0-9.-]{1,127}$/);
const profileId = z.string().min(1).max(128);
const runtimeBindingId = z.string().min(1).max(128);

export const machineCommandSchema = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('plugin-update'), pluginId, version: z.string().regex(/^\d+\.\d+\.\d+$/) }).strict(),
  z.object({
    kind: z.literal('assistant-acknowledgement'), profileId, runtimeBindingId,
    text: z.string().max(500), delaySeconds: z.number().int().min(0).max(120)
  }).strict()
]);

export type MachineCommand = z.infer<typeof machineCommandSchema>;

export function parseMachineCommand(args: string[]): MachineCommand {
  if (args[0] === 'plugin-update' && args.length === 3) {
    return machineCommandSchema.parse({ kind: args[0], pluginId: args[1], version: args[2] });
  }
  if (args[0] === 'assistant-acknowledgement' && args.length === 5) {
    return machineCommandSchema.parse({
      kind: args[0], profileId: args[1], runtimeBindingId: args[2], text: args[3],
      delaySeconds: Number(args[4])
    });
  }
  throw new Error('Usage: machineCli plugin-update <plugin-id> <version> | assistant-acknowledgement <profile-id> <runtime-binding-id> <text> <delay-seconds>');
}

export function withAssistantAcknowledgement(config: unknown, text: string, delaySeconds: number): Record<string, unknown> {
  if (!config || typeof config !== 'object' || Array.isArray(config)) {
    throw new Error('AI Assistant configuration is invalid.');
  }
  const current = config as Record<string, unknown>;
  const acknowledgement = current.acknowledgement && typeof current.acknowledgement === 'object' && !Array.isArray(current.acknowledgement)
    ? current.acknowledgement as Record<string, unknown> : {};
  return { ...current, acknowledgement: { ...acknowledgement, text, texts: [], delaySeconds } };
}
