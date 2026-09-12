const { pathToFileURL } = require('node:url');

// This file is deliberately not transpiled. Native import handles both ESM
// (including top-level await) and CommonJS on development and production hosts.
exports.importPluginModule = (absoluteEntrypoint) => import(pathToFileURL(absoluteEntrypoint).href);
