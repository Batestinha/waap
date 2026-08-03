import type {
  IdentityAddressRef,
  IdentityAddressResolution,
  IdentityAddressService
} from '../src/platform/identity/identityAddressService';

export class IdentityAddressTestDouble implements Pick<IdentityAddressService, 'resolve' | 'aliasesFor' | 'matches'> {
  private readonly mappings = new Map<string, IdentityAddressResolution>();

  constructor(entries: Array<{ wid: string; aliases?: string[]; deliveryChatId?: string }> = []) {
    for (const entry of entries) this.set(entry.wid, entry.aliases, entry.deliveryChatId);
  }

  set(wid: string, aliases: string[] = [wid], deliveryChatId = aliases[0] ?? wid): void {
    const resolution = identityAddressResolution(wid, aliases, deliveryChatId);
    for (const alias of resolution.aliases) this.mappings.set(alias, resolution);
    this.mappings.set(wid, resolution);
  }

  async resolve(wid: string): Promise<IdentityAddressResolution> {
    return this.mappings.get(wid) ?? identityAddressResolution(wid);
  }

  async aliasesFor(ref: IdentityAddressRef): Promise<string[]> {
    const aliases = new Set<string>();
    for (const wid of identityAddressWids(ref)) {
      for (const alias of (await this.resolve(wid)).aliases) aliases.add(alias);
    }
    return [...aliases];
  }

  async matches(left: IdentityAddressRef, right: IdentityAddressRef): Promise<boolean> {
    const [leftAliases, rightAliases] = await Promise.all([this.aliasesFor(left), this.aliasesFor(right)]);
    const rightSet = new Set(rightAliases);
    return leftAliases.some((wid) => rightSet.has(wid));
  }
}

export function identityAddressResolution(
  wid: string,
  aliases: string[] = [wid],
  deliveryChatId = aliases[0] ?? wid
): IdentityAddressResolution {
  const allAliases = [...new Set([wid, ...aliases].filter(Boolean))];
  const phoneWid = allAliases.find((alias) => alias.endsWith('@c.us') || alias.endsWith('@s.whatsapp.net'));
  const phoneWids = [...new Set(allAliases
    .filter((alias) => alias.endsWith('@c.us') || alias.endsWith('@s.whatsapp.net'))
    .map((alias) => `${alias.split('@')[0]}@c.us`))];
  const lidWids = allAliases.filter((alias) => alias.endsWith('@lid'));
  const canonicalWid = phoneWid
    ? `${phoneWid.split('@')[0]}@c.us`
    : allAliases.find((alias) => alias.endsWith('@lid')) ?? allAliases[0] ?? wid;
  return {
    originalWid: wid,
    deliveryChatId,
    canonicalWid,
    mentionWid: canonicalWid,
    addressBookWid: canonicalWid,
    ...(phoneWid ? { phoneWid: `${phoneWid.split('@')[0]}@c.us` } : {}),
    ...(allAliases.find((alias) => alias.endsWith('@lid'))
      ? { lidWid: allAliases.find((alias) => alias.endsWith('@lid')) }
      : {}),
    phoneWids,
    lidWids,
    aliases: allAliases,
    dedupeKey: `wid:${allAliases[0] ?? wid}`
  };
}

function identityAddressWids(ref: IdentityAddressRef): string[] {
  if (!ref) return [];
  if (typeof ref === 'string') return ref ? [ref] : [];
  if (typeof ref === 'object' && 'wid' in ref) {
    return [...new Set([ref.wid, ...ref.aliases].filter(Boolean))];
  }
  return [...new Set(ref.filter(Boolean))];
}
