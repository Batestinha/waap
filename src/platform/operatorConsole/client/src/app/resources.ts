import type { IResourceItem } from '@refinedev/core';
import type { OperatorConsoleManifest } from '../types';
import { routeForPage } from './paths';

export function resourcesFromManifest(manifest: OperatorConsoleManifest): IResourceItem[] {
  return manifest.modules.flatMap((module) =>
    module.pages.map((page) => ({
      name: page.id,
      list: routeForPage(page),
      meta: {
        label: page.navLabel,
        description: page.description,
        moduleId: module.id,
        renderer: page.renderer,
        apiPath: page.apiPath,
        permission: page.permission,
        navGroup: page.navGroup
      }
    }))
  );
}
