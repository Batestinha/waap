/**
 * The WhatsApp Web build currently published, read from web.whatsapp.com's service worker.
 *
 * Ported from Baileys' fetchLatestWaWebVersion (MIT, Copyright (c) 2025 Rajeh Taher/WhiskeySockets),
 * which this monitor used before WABP stopped shipping Baileys: same request, same headers, same parse.
 */
const SERVICE_WORKER_URL = 'https://web.whatsapp.com/sw.js';
// The minimal headers web.whatsapp.com answers without its anti-bot page.
const SERVICE_WORKER_HEADERS = {
  'sec-fetch-site': 'none',
  'user-agent': 'Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0.0.0 Safari/537.36'
};

export function webBuildFromServiceWorker(text: string): string | undefined {
  const match = text.match(/(?:\\?["']client_revision\\?["']|client_revision)\s*:\s*["']?(\d+)/);
  return match?.[1] ? `2.3000.${Number(match[1])}` : undefined;
}

export async function fetchPublishedWebBuild(
  options: { signal?: AbortSignal | undefined; fetchImpl?: typeof fetch | undefined } = {}
): Promise<string> {
  const fetchImpl = options.fetchImpl ?? fetch;
  let build: string | undefined;
  try {
    const response = await fetchImpl(SERVICE_WORKER_URL, {
      method: 'GET',
      headers: SERVICE_WORKER_HEADERS,
      ...(options.signal ? { signal: options.signal } : {})
    });
    if (response.ok) {
      build = webBuildFromServiceWorker(await response.text());
    }
  } catch {
    build = undefined;
  }
  if (!build) throw new Error('Published build unavailable');
  return build;
}
