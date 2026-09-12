import { z } from 'zod';

export interface IdentityAddressResolution {
  displayName?: string | undefined;
  originalWid: string;
  deliveryChatId: string;
  canonicalWid: string;
  mentionWid: string;
  addressBookWid: string;
  phoneWid?: string | undefined;
  /** Digits-only phone projection selected by the authoritative identity service. */
  phoneNumber?: string | undefined;
  lidWid?: string | undefined;
  phoneWids: string[];
  lidWids: string[];
  aliases: string[];
  dedupeKey: string;
  identityId?: string | undefined;
}

export type StableIdentityAddressResolution = IdentityAddressResolution & {
  identityId: string;
};

export interface PersistedStableIdentityMatch {
  wid: string;
  resolution: StableIdentityAddressResolution;
}

export const identityAddressResolutionSchema = z.object({
  displayName: z.string().optional(),
  originalWid: z.string(),
  deliveryChatId: z.string(),
  canonicalWid: z.string(),
  mentionWid: z.string(),
  addressBookWid: z.string(),
  phoneWid: z.string().optional(),
  phoneNumber: z.string().optional(),
  lidWid: z.string().optional(),
  phoneWids: z.array(z.string()),
  lidWids: z.array(z.string()),
  aliases: z.array(z.string()),
  dedupeKey: z.string(),
  identityId: z.string().optional()
});

export const stableIdentityAddressResolutionSchema = identityAddressResolutionSchema.extend({
  identityId: z.string().min(1)
});

