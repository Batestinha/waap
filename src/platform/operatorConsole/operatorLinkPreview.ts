import { lookup } from 'node:dns/promises';
import { get } from 'node:https';
import { BlockList, isIP } from 'node:net';
import { StringDecoder } from 'node:string_decoder';
import { z } from 'zod';
import { messagePreviewLimits, parsePreviewUrl } from '../whatsappControls/messagePreviewUrl';
import { createKeyedResultCache } from './keyedResultCache';

const deadlineMs = 5_000;
const maxBytes = 1024 * 1024;
const redirectStatuses = new Set([301, 302, 303, 307, 308]);
const previewInput = z.object({ url: z.string().max(messagePreviewLimits.url) }).strict();
type Metadata = { title: string; description: string };

const nonPublic = new BlockList();
// IANA special-use IPv4, plus the Azure platform virtual address.
for (const [network, bits] of [
  ['0.0.0.0', 8], ['10.0.0.0', 8], ['100.64.0.0', 10], ['127.0.0.0', 8], ['169.254.0.0', 16],
  ['172.16.0.0', 12], ['192.0.0.0', 24], ['192.0.2.0', 24], ['192.88.99.0', 24], ['192.168.0.0', 16],
  ['198.18.0.0', 15], ['198.51.100.0', 24], ['203.0.113.0', 24], ['224.0.0.0', 3], ['168.63.129.16', 32]
] as const) nonPublic.addSubnet(network, bits, 'ipv4');

const globalIpv6 = new BlockList();
globalIpv6.addSubnet('2000::', 3, 'ipv6');
for (const [network, bits] of [
  ['2001::', 23], ['2001:db8::', 32], ['2002::', 16], ['3fff::', 20]
] as const) nonPublic.addSubnet(network, bits, 'ipv6');

export function publicPreviewAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !nonPublic.check(address, 'ipv4');
  return family === 6 && !address.includes('%') && globalIpv6.check(address, 'ipv6') && !nonPublic.check(address, 'ipv6');
}

const entities: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: ' ',
  ndash: '–', mdash: '—', hellip: '…', rsquo: '’', lsquo: '‘', rdquo: '”', ldquo: '“', copy: '©' };

function plainText(value: string, limit: number): string {
  const text = value.replace(/&(#x[\da-f]+|#\d+|[a-z][a-z\d]*);/gi, (entity, code: string) => {
    if (!code.startsWith('#')) return Object.hasOwn(entities, code) ? entities[code]! : entity;
    const hex = code[1]?.toLowerCase() === 'x';
    const point = Number.parseInt(code.slice(hex ? 2 : 1), hex ? 16 : 10);
    return point > 0 && point <= 0x10ffff && !(point >= 0xd800 && point <= 0xdfff) ? String.fromCodePoint(point) : '\ufffd';
  }).replace(/[\x00-\x1f\x7f-\x9f\s]+/gu, ' ').trim();
  let bytes = 0;
  let end = 0;
  for (const char of text) {
    bytes += Buffer.byteLength(char);
    if (bytes > limit) break;
    end += char.length;
  }
  return text.slice(0, end).trimEnd();
}

function metadata(html: string): Metadata | null {
  const fields = new Map<string, string>();
  let title = '';
  // Skip comments and raw-text elements. Consume an incomplete trailing tag, including quoted attributes.
  const tokens = /<!--[^]*?(?:-->|$)|<(script|style|template|textarea|title)\b(?:[^'"<>]|"[^"]*"|'[^']*')*>([^]*?)(?:(<\/\1\s*>)|$)|<\/?[a-z](?:[^'"<>]|"[^"]*"|'[^']*')*>|(<\/?[a-z](?:[^'"<>]|"[^"]*"|'[^']*')*(?:"[^"]*|'[^']*)?$)/gi;
  for (const match of html.matchAll(tokens)) {
    const tag = match[0];
    if (match[4]) break;
    if (/^<\/?body\b|^<\/head\b/i.test(tag)) break;
    if (match[1]?.toLowerCase() === 'title' && match[3] && !title) title = match[2] ?? '';
    if (!/^<meta[\s/>]/i.test(tag)) continue;
    const attributes = new Map<string, string>();
    for (const attr of tag.slice(5, -1).matchAll(/([^\s=/>]+)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s>]+)))?/g)) {
      const name = attr[1]!.toLowerCase();
      if (!attributes.has(name)) attributes.set(name, attr[2] ?? attr[3] ?? attr[4] ?? '');
    }
    const key = (attributes.get('property') ?? attributes.get('name'))?.toLowerCase();
    const content = attributes.get('content');
    if (key && content && !fields.has(key)) fields.set(key, content);
  }
  const result = {
    title: plainText(fields.get('og:title') ?? '', messagePreviewLimits.title) || plainText(title, messagePreviewLimits.title),
    description: plainText(fields.get('og:description') ?? '', messagePreviewLimits.description) ||
      plainText(fields.get('description') ?? '', messagePreviewLimits.description)
  };
  return result.title ? result : null;
}

function requestPreview(url: URL, hostname: string, address: string, signal: AbortSignal): Promise<{ location: string } | { html: string } | null> {
  return new Promise((resolve, reject) => {
    const request = get(url, {
      hostname: address, servername: isIP(hostname) ? '' : hostname, rejectUnauthorized: true, agent: false, signal,
      headers: { Host: url.host, Accept: 'text/html', 'Accept-Encoding': 'identity', 'User-Agent': 'LinkPreview/1.0' }
    }, async response => {
      try {
        if (redirectStatuses.has(response.statusCode ?? 0) && response.headers.location) {
          resolve({ location: response.headers.location });
          return;
        }
        if (response.statusCode !== 200 || response.headers['content-type']?.split(';')[0]?.trim().toLowerCase() !== 'text/html' ||
          (response.headers['content-encoding'] && response.headers['content-encoding'] !== 'identity')) {
          resolve(null);
          return;
        }
        const decoder = new StringDecoder('utf8');
        let html = '';
        let remaining = maxBytes;
        for await (const chunk of response.iterator({ destroyOnReturn: false }) as AsyncIterable<Buffer>) {
          const bytes = chunk.subarray(0, remaining);
          html += decoder.write(bytes);
          remaining -= bytes.length;
          if (remaining === 0) break;
        }
        if (remaining > 0) html += decoder.end();
        resolve({ html });
      } catch (error) {
        reject(error);
      } finally {
        response.destroy();
      }
    });
    request.on('error', reject);
  });
}

export async function fetchOperatorLinkPreview(raw: string): Promise<Metadata | null> {
  const controller = new AbortController();
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<null>(resolve => {
    timer = setTimeout(() => { controller.abort(); resolve(null); }, deadlineMs);
  });
  const fetchMetadata = async () => {
    let candidate = raw;
    for (let hop = 0; hop <= 3; hop++) {
      const url = parsePreviewUrl(candidate);
      if (!url) return null;
      const hostname = url.hostname.replace(/^\[|\]$|\.$/g, '');
      const addresses = isIP(hostname) ? [{ address: hostname }] :
        hostname.includes('.') ? await lookup(`${hostname}.`, { all: true }) : [];
      controller.signal.throwIfAborted();
      const first = addresses[0];
      if (!first || addresses.some(({ address }) => !publicPreviewAddress(address))) return null;
      const response = await requestPreview(url, hostname, first.address, controller.signal);
      if (!response) return null;
      if ('html' in response) return metadata(response.html);
      const location = response.location.trim();
      if (/[\s\\\x00-\x1f\x7f]/u.test(location)) return null;
      // Preserve the authority for validation, including empty credentials that URL would discard.
      candidate = location.startsWith('//') ? `https:${location}` :
        /^[a-z][a-z0-9+.-]*:/i.test(location) ? location : new URL(location, url).href;
    }
    return null;
  };
  try { return await Promise.race([fetchMetadata(), deadline]); }
  catch { return null; }
  finally { clearTimeout(timer); }
}

export function createOperatorLinkPreview() {
  const cache = createKeyedResultCache<Metadata | null>({ ttlMs: 5 * 60_000, maxEntries: 128, staleWhileRevalidate: false });
  const windows = new Map<string, { count: number; resetAt: number }>();
  return async (input: unknown, operatorId: string): Promise<{ preview: Metadata | null }> => {
    const now = Date.now();
    const previous = windows.get(operatorId);
    if (!previous || previous.resetAt <= now) {
      if (windows.size >= 1024) {
        for (const [id, window] of windows) if (window.resetAt <= now) windows.delete(id);
        if (windows.size >= 1024 && !previous) return { preview: null };
      }
      windows.set(operatorId, { count: 0, resetAt: now + 60_000 });
    }
    const window = windows.get(operatorId)!;
    if (window.count >= 20) return { preview: null };
    window.count++;
    const parsed = previewInput.safeParse(input);
    if (!parsed.success) return { preview: null };
    const url = parsePreviewUrl(parsed.data.url);
    if (!url) return { preview: null };
    url.hash = '';
    return { preview: await cache.get(url.href, () => fetchOperatorLinkPreview(url.href)) };
  };
}
