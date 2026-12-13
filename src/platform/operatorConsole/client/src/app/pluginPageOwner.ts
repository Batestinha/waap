import type { OperatorConsoleManifest, OperatorConsolePageDescriptor } from '../types';

export function pluginPageOwner(manifest: OperatorConsoleManifest, page: OperatorConsolePageDescriptor) {
  return manifest.modules.find(module => module.id.startsWith('plugin:') && module.pages.includes(page))?.title;
}

