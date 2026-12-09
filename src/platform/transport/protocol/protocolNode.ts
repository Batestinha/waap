import { createHash, randomBytes } from 'node:crypto';

/**
 * A WhatsApp binary-protocol node, as the runtime builds and parses request stanzas.
 * The shape and the helpers below follow the conventions the runtime's stanza builders and
 * parsers were written against, so they keep working unchanged on the whatsmeow protocol bridge.
 */
export interface ProtocolNode {
  tag: string;
  attrs: { [key: string]: string };
  content?: ProtocolNode[] | string | Uint8Array | undefined;
}

export const S_WHATSAPP_NET = '@s.whatsapp.net';

export interface DecodedJid {
  server: string;
  user: string;
  domainType: number;
  device: number | undefined;
}

export function jidEncode(user: string | number | null | undefined, server: string, device?: number, agent?: number): string {
  return `${user || ''}${agent ? `_${agent}` : ''}${device ? `:${device}` : ''}@${server}`;
}

export function jidDecode(jid: string | undefined | null): DecodedJid | undefined {
  const separator = typeof jid === 'string' ? jid.indexOf('@') : -1;
  if (separator < 0 || typeof jid !== 'string') {
    return undefined;
  }
  const server = jid.slice(separator + 1);
  const userCombined = jid.slice(0, separator);
  const [userAgent = '', device] = userCombined.split(':');
  const [user = '', agent] = userAgent.split('_');
  let domainType = 0;
  if (server === 'lid') {
    domainType = 1;
  } else if (server === 'hosted') {
    domainType = 128;
  } else if (server === 'hosted.lid') {
    domainType = 129;
  } else if (agent) {
    domainType = parseInt(agent, 10);
  }
  return { server, user, domainType, device: device ? Number(device) : undefined };
}

/** user@server without device or agent, with c.us written as s.whatsapp.net. */
export function jidNormalizedUser(jid: string | undefined | null): string {
  const result = jidDecode(jid);
  if (!result) {
    return '';
  }
  return jidEncode(result.user, result.server === 'c.us' ? 's.whatsapp.net' : result.server);
}

export function isPnUser(jid: string | undefined | null): boolean {
  return Boolean(jid?.endsWith('@s.whatsapp.net'));
}

export function isLidUser(jid: string | undefined | null): boolean {
  return Boolean(jid?.endsWith('@lid'));
}

export function isJidGroup(jid: string | undefined | null): boolean {
  return Boolean(jid?.endsWith('@g.us'));
}

const BOT_USER = /^1313555\d{4}$|^131655500\d{2}$/;

export function isJidBot(jid: string | undefined | null): boolean {
  return Boolean(jid && BOT_USER.test(jid.split('@')[0] ?? '') && jid.endsWith('@c.us'));
}

export function getAllBinaryNodeChildren(node: ProtocolNode): ProtocolNode[] {
  return Array.isArray(node.content) ? node.content : [];
}

export function getBinaryNodeChildren(node: ProtocolNode | undefined, childTag: string): ProtocolNode[] {
  if (!node || !Array.isArray(node.content)) {
    return [];
  }
  return node.content.filter((child) => child.tag === childTag);
}

export function getBinaryNodeChild(node: ProtocolNode | undefined, childTag: string): ProtocolNode | undefined {
  return getBinaryNodeChildren(node, childTag)[0];
}

export function getBinaryNodeChildString(node: ProtocolNode | undefined, childTag: string): string | undefined {
  const child = getBinaryNodeChild(node, childTag)?.content;
  if (child instanceof Uint8Array) {
    return Buffer.from(child).toString('utf-8');
  }
  return typeof child === 'string' ? child : undefined;
}

/** A WhatsApp Web style message ID: 3EB0 and 18 hex digits of a hash over time, user and randomness. */
export function generateMessageIdV2(userId?: string): string {
  const data = Buffer.alloc(8 + 20 + 16);
  data.writeBigUInt64BE(BigInt(Math.floor(Date.now() / 1000)));
  const user = userId ? jidDecode(userId)?.user : undefined;
  if (user) {
    data.write(user, 8);
    data.write('@c.us', 8 + user.length);
  }
  randomBytes(16).copy(data, 28);
  return '3EB0' + createHash('sha256').update(data).digest('hex').toUpperCase().substring(0, 18);
}

/** Request tags as WhatsApp Web writes them: a random "a.b-" prefix per session and a counter. */
export function createMessageTagGenerator(): () => string {
  const bytes = randomBytes(4);
  const prefix = `${bytes.readUInt16BE(0)}.${bytes.readUInt16BE(2)}-`;
  let counter = 1;
  return () => `${prefix}${counter++}`;
}
