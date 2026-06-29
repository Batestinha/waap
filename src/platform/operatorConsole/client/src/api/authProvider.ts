import type { AuthProvider } from '@refinedev/core';
import type { AuthStatus, OperatorConsoleManifest } from '../types';
import { api, checkSession, errorMessage } from './client';

export function createOperatorAuthProvider(input: {
  authStatus: AuthStatus;
  manifest: OperatorConsoleManifest;
  onAuthenticatedChange: (authenticated: boolean) => void;
}): AuthProvider {
  return {
    async login(params: { token?: string }) {
      try {
        await api('/api/v1/auth/session', { method: 'POST', bodyJson: { token: params.token ?? '' } });
        input.onAuthenticatedChange(true);
        return { success: true, redirectTo: '/' };
      } catch (error) {
        return { success: false, error: new Error(errorMessage(error)) };
      }
    },
    async logout() {
      await api('/api/v1/auth/session', { method: 'DELETE' });
      input.onAuthenticatedChange(false);
      return { success: true, redirectTo: '/login' };
    },
    async check() {
      const authenticated = await checkSession(input.authStatus.required);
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
        name: 'Operator',
        product: input.manifest.product.name,
        remoteMode: input.manifest.remote.mode
      };
    },
    async getPermissions() {
      return input.manifest.modules.flatMap((module) => module.permissions);
    }
  };
}
