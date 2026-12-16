import type { PluginManifest } from '../manifest';
import { validatePluginConsoleOperations, type ConsolePlugin, type PluginConsoleContext,
  type PluginConsoleOperationDeclaration } from '../../../../packages/plugin-sdk/src/console-operations';

export async function executePluginConsoleOperation(input: {
  plugin: ConsolePlugin & { manifest: PluginManifest };
  operationId: string;
  authorization: PluginConsoleOperationDeclaration['authorization'];
  /** Set by read-only transports (HTTP GET): a mutation is refused before the plugin runs. */
  access?: 'read' | undefined;
  payload: unknown;
  createContext(declaration: PluginConsoleOperationDeclaration): Promise<{
    context: PluginConsoleContext;
    close(): void;
  }>;
}): Promise<unknown> {
  validatePluginConsoleOperations(input.plugin.manifest);
  const declarations = (input.plugin.manifest.consoleOperations ?? []).filter(op => op.authorization !== 'installation-operator');
  const declaration = declarations.find(candidate => candidate.operationId === input.operationId);
  if (!declaration || !input.plugin.registerConsoleOperations) {
    throw Object.assign(new Error('The installed plugin does not provide this console operation.'), { statusCode: 404 });
  }
  if (declaration.authorization !== input.authorization) {
    throw Object.assign(new Error('Console operation authorization does not match the route.'), { statusCode: 403 });
  }
  if (input.access === 'read' && declaration.access !== 'read') {
    throw Object.assign(new Error('This console operation changes state: send it as a POST.'), { statusCode: 405 });
  }
  const invocation = await input.createContext(declaration);
  try {
    if (invocation.context.pluginId !== input.plugin.manifest.pluginId) throw new Error('Console context owner mismatch.');
    const registrations = input.plugin.registerConsoleOperations(invocation.context);
    const declaredIds = new Set(declarations.map(candidate => candidate.operationId));
    const handlers = new Map<string, typeof registrations[number]>();
    for (const registration of registrations) {
      if (!declaredIds.has(registration.operationId) || handlers.has(registration.operationId) || typeof registration.handler !== 'function') {
        throw new Error('Invalid, duplicate or undeclared plugin console handler.');
      }
      handlers.set(registration.operationId, registration);
    }
    if (handlers.size !== declaredIds.size) throw new Error('Plugin console registration is incomplete.');
    return await handlers.get(input.operationId)!.handler(input.payload);
  } finally {
    // A provider keeps its database connections until the operation settles,
    // including interrupted network calls and recovery after a lost CAS response.
    invocation.close();
  }
}
