import { createRequire } from 'node:module';

// Load through Node rather than a source transformer or test VM. The small
// runtime package retains native import in the CommonJS production build.
const nativeLoader = createRequire(__filename)('@wabp/plugin-module-loader') as {
  importPluginModule(absoluteEntrypoint: string): Promise<unknown>;
};

/** Called only after resolvePluginEntrypoint has validated the package boundary. */
export function importPluginModule(absoluteEntrypoint: string): Promise<unknown> {
  return nativeLoader.importPluginModule(absoluteEntrypoint);
}
