export const POLL_HISTORY_OWNED_DATA_RESOURCE = 'transport.poll-history' as const;

export const PLUGIN_OWNED_DATA_RESOURCES = [POLL_HISTORY_OWNED_DATA_RESOURCE] as const;

export type PluginOwnedDataResource = (typeof PLUGIN_OWNED_DATA_RESOURCES)[number];

export interface PluginOwnedDataDeclaration {
  resource: PluginOwnedDataResource;
}

export function ownsPluginDataResource(
  declarations: readonly PluginOwnedDataDeclaration[] | undefined,
  resource: PluginOwnedDataResource
): boolean {
  return declarations?.some((declaration) => declaration.resource === resource) ?? false;
}
