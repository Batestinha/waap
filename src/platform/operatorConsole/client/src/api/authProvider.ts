import { SIGNED_OUT_EVENT } from "./browser-auth";
import { api } from './client';

/** Ends the workspace session, tells the app it is signed out and goes to the central logout page. */
export async function logoutOperator(onAuthenticatedChange: (authenticated: boolean) => void): Promise<void> {
  const { logoutUrl } = await api<{ logoutUrl: string }>('/api/v1/auth/logout/workspace', { method: 'POST' });
  window.dispatchEvent(new Event(SIGNED_OUT_EVENT));
  onAuthenticatedChange(false);
  window.location.assign(logoutUrl);
}
