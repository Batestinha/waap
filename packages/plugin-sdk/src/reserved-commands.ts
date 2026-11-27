export const RESERVED_CORE_COMMAND_NAMESPACES = ['back', 'cancel', 'stop', 'skip', 'keep', 'chatarchive', 'subscriptions'] as const;

export const CORE_FLOW_CONTROL_COMMAND_NAMESPACES = ['back', 'cancel', 'stop', 'skip', 'keep'] as const;

export type ReservedCoreCommandNamespace = (typeof RESERVED_CORE_COMMAND_NAMESPACES)[number];
export type CoreFlowControlCommandNamespace = (typeof CORE_FLOW_CONTROL_COMMAND_NAMESPACES)[number];

export function isReservedCoreCommandNamespace(namespace: string): namespace is ReservedCoreCommandNamespace {
  return (RESERVED_CORE_COMMAND_NAMESPACES as readonly string[]).includes(namespace.trim().toLowerCase());
}

export function isCoreFlowControlCommandNamespace(namespace: string): namespace is CoreFlowControlCommandNamespace {
  return (CORE_FLOW_CONTROL_COMMAND_NAMESPACES as readonly string[]).includes(namespace.trim().toLowerCase());
}

export function reservedCoreCommandNamespace(command: string): ReservedCoreCommandNamespace | undefined {
  const match = command.trim().toLowerCase().match(/^\/([a-z][a-z0-9_-]*)(?:\s|$)/);
  const namespace = match?.[1];
  return namespace && isReservedCoreCommandNamespace(namespace) ? namespace : undefined;
}

export function coreFlowControlCommand(input: string): CoreFlowControlCommandNamespace | undefined {
  const match = input.trim().toLowerCase().match(/^\/([a-z][a-z0-9_-]*)$/);
  const namespace = match?.[1];
  return namespace && isCoreFlowControlCommandNamespace(namespace) ? namespace : undefined;
}
