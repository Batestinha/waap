import { z } from 'zod';

const identifier = z.string().min(1).max(160).regex(/^[a-z][a-z0-9._-]*$/);
const switchPath = z.string().regex(/^[a-z][A-Za-z0-9]*$/);

export const workspaceCapabilitySchema = z.object({
  capabilityId: identifier,
  commands: z.array(z.string().regex(/^\/[a-z][a-z0-9-]*$/)).optional(),
  triggers: z.array(identifier).optional(),
  enabledSetting: switchPath.optional(),
  triggerSetting: switchPath.optional(),
  announcementSetting: switchPath.optional()
}).strict();

export type WorkspaceCapability = z.infer<typeof workspaceCapabilitySchema>;

type Owner = { pluginId: string; commands: readonly string[]; workspaceCapabilities?: readonly WorkspaceCapability[] | undefined };

/** Validate the complete activation before registering any command, hook or delivery poller. */
export function validateWorkspaceOwners(manifests: readonly Owner[]): void {
  const owners = new Map<string, string>();
  for (const manifest of manifests) {
    for (const declaration of manifest.workspaceCapabilities ?? []) {
      const claim = workspaceCapabilitySchema.parse(declaration);
      for (const command of claim.commands ?? []) {
        if (!manifest.commands.includes(command)) throw new Error(`Undeclared Workspace command ${command} in ${manifest.pluginId}`);
        if (manifests.some(other => other.pluginId !== manifest.pluginId &&
          other.commands.some(entry => entry.split(/\s+/)[0] === command))) throw new Error(`Duplicate Workspace command ${command}`);
      }
      for (const key of [claim.capabilityId, ...(claim.commands ?? []), ...(claim.triggers ?? [])]) {
        if (owners.has(key)) throw new Error(`Duplicate Workspace claim ${key} in ${owners.get(key)} and ${manifest.pluginId}`);
        owners.set(key, manifest.pluginId);
      }
    }
  }
}
