import { api, type ApiOptions } from '../../api/client';

// Never persist a connection secret or put it in a URL, status update or history.
const connections = new Map<string, string>();
export function setViewerCredential(id: string, credential?: string) {
  if (credential) connections.set(id, credential);
  else connections.delete(id);
}
export function viewerHeaders(id: string, source?: HeadersInit) {
  const headers = new Headers(source);
  const credential = connections.get(id);
  if (credential) headers.set('x-wabp-viewer', credential);
  return headers;
}
export function viewerApi<T>(id: string, url: string, options: ApiOptions) {
  return api<T>(url, { ...options, headers: viewerHeaders(id, options.headers) });
}

export function viewerInput<T>(id: string, body: Record<string, unknown>) {
  return viewerApi<T>(id, '/api/v1/whatsapp-web/input', {
    method: 'POST',
    bodyJson: { ...body, viewerId: id },
    signal: AbortSignal.timeout(8_000)
  });
}
