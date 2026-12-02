import { AUTH_INVALID_EVENT, SIGNED_OUT_EVENT } from "./browser-auth";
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
      window.location.assign(centralLoginUrl(`${window.location.pathname}${window.location.search}${window.location.hash}`));
      return { success: true };
    },
    async logout() {
      const { logoutUrl } = await api<{ logoutUrl: string }>('/api/v1/auth/logout/workspace', { method: 'POST' });
      window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
      input.onAuthenticatedChange(false);
      window.location.assign(logoutUrl);
      return { success: true };
    },
    async check() {
      const authenticated = await checkSession();
      return authenticated ? { authenticated: true } : { authenticated: false, redirectTo: '/login' };
    },
    async onError(error) {
      if (error && typeof error === 'object' && 'status' in error && error.status === 401) {
        window.dispatchEvent(new Event(AUTH_INVALID_EVENT));
        return {};
      }
      return {};
    },
    async getIdentity() {
      return {
        id: input.session.operatorId,
        name: input.session.displayName,
        product: input.manifest.product.name,
        remoteMode: input.manifest.remote.mode
      };
    },
    async getPermissions() {
      return input.manifest.modules.flatMap((module) => module.permissions);
    }
  };
}
