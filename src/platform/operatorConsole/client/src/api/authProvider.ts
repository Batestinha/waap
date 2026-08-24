import type { AuthProvider } from '@refinedev/core';
import type { OperatorConsoleManifest, OperatorConsoleSession } from '../types';
import { api, centralLoginUrl, checkSession } from './client';

export function createOperatorAuthProvider(input: {
  manifest: OperatorConsoleManifest;
  session: OperatorConsoleSession;
  onAuthenticatedChange: (authenticated: boolean) => void;
}): AuthProvider {
  return {
    async login() {
      window.location.assign(centralLoginUrl(`${window.location.pathname}${window.location.search}`));
      return { success: true };
    },
    async logout() {
      await api('/api/v1/auth/logout', { method: 'POST' });
      input.onAuthenticatedChange(false);
      return { success: true, redirectTo: '/login?signedOut=1' };
    },
    async check() {
      const authenticated = await checkSession();
      return authenticated ? { authenticated: true } : { authenticated: false, redirectTo: '/login' };
    },
    async onError(error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 401) {
        return { logout: true, redirectTo: '/login' };
      }
      return {};
    },
    async getIdentity() {
      return {
        id: input.session.topomareUserId,
        name: 'Topomare owner',
        product: input.manifest.product.name,
        remoteMode: input.manifest.remote.mode
      };
    },
    async getPermissions() {
      return input.manifest.modules.flatMap((module) => module.permissions);
    }
  };
}
