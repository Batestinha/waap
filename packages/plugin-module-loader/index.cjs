const { pathToFileURL } = require('node:url');

// This file is deliberately not transpiled. Native import handles both ESM
// (including top-level await) and CommonJS on development and production hosts.
exports.importPluginModule = (absoluteEntrypoint) => import(pathToFileURL(absoluteEntrypoint).href);

// Plugins ship their own SDK versions. A versioned symbol gives each of them
// the same read-only shapes without resolving files outside its package.
// Install in Node's native realm, where the imported modules run.
const icons = Symbol.for('@waaps/plugin-sdk/material-icons/v1');
if (!Object.hasOwn(globalThis, icons)) {
  let catalog;
  Object.defineProperty(globalThis, icons, {
    get() { return catalog ??= Object.freeze(require('./material-icons.json').icons); }
  });
}
