/** Compatibility exports for packages published before Console Extensions. */
export * from './console-extensions';
export {
  consoleExtensionSchema as operatorConsoleToolSchema,
  consoleExtensionTargetSchema as consoleToolTargetSchema,
  type ConsoleExtension as OperatorConsoleTool,
  type ConsoleExtensionContext as ConsoleToolContext,
  type ConsoleExtensionTarget as ConsoleToolTarget
} from './console-extensions';
