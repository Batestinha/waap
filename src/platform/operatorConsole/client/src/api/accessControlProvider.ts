import type { AccessControlProvider } from '@refinedev/core';
import type { OperatorConsoleManifest } from '../types';

export function createAccessControlProvider(manifest: OperatorConsoleManifest): AccessControlProvider {
  const knownPermissions = new Set(manifest.modules.flatMap((module) => [
    ...module.permissions,
    ...(module.actions ?? []).flatMap((action) => action.permission ? [action.permission] : [])
  ]));

  return {
    async can({ params }) {
      const permission = params && typeof params === 'object' && 'permission' in params
        ? String(params.permission)
        : '';
      if (!permission) {
        return { can: true };
      }
      return knownPermissions.has(permission)
        ? { can: true }
        : { can: false, reason: `Permission ${permission} is not present in the console manifest.` };
    },
    options: {
      buttons: {
        enableAccessControl: true,
        hideIfUnauthorized: true
      }
    }
  };
}
