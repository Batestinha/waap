import web from 'whatsapp-web.js';
import type { Client } from 'whatsapp-web.js';
import type { PrivateProbePage } from './privateProbes';

/** The viewer already owns a signed-in page. The library version reader only needs that page. */
export async function readWhatsAppWebVersion(page: PrivateProbePage): Promise<string | undefined> {
  const version = await web.Client.prototype.getWWebVersion.call({ pupPage: page } as Client);
  return typeof version === 'string' && version.trim() ? version : undefined;
}
