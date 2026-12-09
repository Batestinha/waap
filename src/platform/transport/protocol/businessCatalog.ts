import {
  getBinaryNodeChild,
  getBinaryNodeChildren,
  getBinaryNodeChildString,
  jidNormalizedUser,
  S_WHATSAPP_NET,
  type ProtocolNode
} from './protocolNode';
import type { ProtocolSocket } from './protocolSocket';

export interface CatalogProduct {
  id: string | undefined;
  name: string | undefined;
  description: string | undefined;
  url: string | undefined;
  isHidden: boolean;
}

export interface CatalogPage {
  products: CatalogProduct[];
  nextPageCursor: string | undefined;
}

/** A business account's product catalog page request (`w:biz:catalog`), as WhatsApp Web sends it. */
export function buildCatalogQuery(input: { jid: string; limit: number; cursor?: string | undefined }): ProtocolNode {
  const parameters: ProtocolNode[] = [
    { tag: 'limit', attrs: {}, content: Buffer.from(String(input.limit || 10)) },
    { tag: 'width', attrs: {}, content: Buffer.from('100') },
    { tag: 'height', attrs: {}, content: Buffer.from('100') }
  ];
  if (input.cursor) {
    parameters.push({ tag: 'after', attrs: {}, content: input.cursor });
  }
  return {
    tag: 'iq',
    attrs: { to: S_WHATSAPP_NET, type: 'get', xmlns: 'w:biz:catalog' },
    content: [{
      tag: 'product_catalog',
      attrs: { jid: jidNormalizedUser(input.jid), allow_shop_source: 'true' },
      content: parameters
    }]
  };
}

export function parseCatalogResponse(node: ProtocolNode): CatalogPage {
  const catalog = getBinaryNodeChild(node, 'product_catalog');
  const products = getBinaryNodeChildren(catalog, 'product').map((product) => ({
    id: getBinaryNodeChildString(product, 'id'),
    name: getBinaryNodeChildString(product, 'name'),
    description: getBinaryNodeChildString(product, 'description'),
    url: getBinaryNodeChildString(product, 'url'),
    isHidden: product.attrs.is_hidden === 'true'
  }));
  const paging = getBinaryNodeChild(catalog, 'paging');
  return { products, nextPageCursor: paging ? getBinaryNodeChildString(paging, 'after') : undefined };
}

/** A business profile request (`w:biz`). */
export function buildBusinessProfileQuery(jid: string): ProtocolNode {
  return {
    tag: 'iq',
    attrs: { to: S_WHATSAPP_NET, xmlns: 'w:biz', type: 'get' },
    content: [{ tag: 'business_profile', attrs: { v: '244' }, content: [{ tag: 'profile', attrs: { jid } }] }]
  };
}

/** The business profile's websites, or undefined when the account has no business profile. */
export function parseBusinessProfileWebsites(node: ProtocolNode): string[] | undefined {
  const profile = getBinaryNodeChild(getBinaryNodeChild(node, 'business_profile'), 'profile');
  if (!profile) {
    return undefined;
  }
  const website = nodeText(getBinaryNodeChild(profile, 'website'));
  return website ? [website] : [];
}

function nodeText(node: ProtocolNode | undefined): string | undefined {
  const content = node?.content;
  if (content instanceof Uint8Array) {
    return Buffer.from(content).toString('utf-8');
  }
  return typeof content === 'string' ? content : undefined;
}

/**
 * One page of a business account's visible products, and on the first page its websites.
 * The profile is best-effort: a catalog without a readable profile still lists its products.
 */
export async function readBusinessCatalog(socket: ProtocolSocket, jid: string, cursor?: string): Promise<{
  products: Array<{ id: string | undefined; name: string | undefined; description: string | undefined; url: string | undefined }>;
  cursor: string | undefined;
  websites?: string[];
}> {
  const [page, websites] = await Promise.all([
    socket.query(buildCatalogQuery({ jid, limit: 20, ...(cursor ? { cursor } : {}) })).then(parseCatalogResponse),
    !cursor
      ? socket.query(buildBusinessProfileQuery(jid)).then(parseBusinessProfileWebsites).catch(() => undefined)
      : Promise.resolve(undefined)
  ]);
  return {
    products: page.products.filter((product) => !product.isHidden).map((product) => ({
      id: product.id, name: product.name, description: product.description, url: product.url
    })),
    cursor: page.nextPageCursor,
    // A profile without a website still reports an empty list, as before.
    ...(websites ? { websites } : {})
  };
}
