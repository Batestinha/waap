import type { PrismaClient } from '@prisma/client';
import { z } from 'zod';
import type {
  ConfiguredAccountAddressMatch,
  IdentityAddressService
} from '../../platform/identity/identityAddressService';
import type { TransportProviderRuntimeId } from '../../platform/transport/transportTypes';

const configuredAccountAddressMatchSchema = z.discriminatedUnion('ok', [
  z.object({
    ok: z.literal(true),
    identityId: z.string().trim().min(1),
    accountWid: z.string().trim().min(1),
    phoneNumber: z.string().trim().min(1).nullable()
  }),
  z.object({
    ok: z.literal(false),
    expected: z.string().trim().min(1),
    actual: z.string().trim().min(1)
  })
]);

export const sessionLinkerReadyIdentitySchema = z.object({
  accountId: z.string().trim().min(1).nullable(),
  match: configuredAccountAddressMatchSchema
});

export type SessionLinkerReadyIdentity = z.infer<typeof sessionLinkerReadyIdentitySchema>;

/**
 * Resolve the authenticated self identity while the live transport source is
 * available. The operator-console parent must consume this result instead of
 * resolving the raw ready WID through its source-less identity service.
 */
export async function resolveSessionLinkerReadyIdentity(input: {
  db: PrismaClient;
  identityAddresses: Pick<IdentityAddressService, 'matchConfiguredAccount' | 'resolveStableIdentity'>;
  accountId?: string | undefined;
  observedWid: string;
  providerId: TransportProviderRuntimeId;
}): Promise<SessionLinkerReadyIdentity> {
  const accountId = input.accountId?.trim();
  let match: ConfiguredAccountAddressMatch;
  if (accountId) {
    const account = await input.db.whatsAppAccount.findUnique({
      where: { id: accountId },
      select: {
        identityId: true,
        wid: true,
        phoneNumber: true
      }
    });
    if (!account) {
      throw new Error(`Unknown WhatsApp account ${accountId} while verifying provider-ready identity.`);
    }
    match = await input.identityAddresses.matchConfiguredAccount(account, input.observedWid);
  } else {
    const identity = await input.identityAddresses.resolveStableIdentity(
      input.observedWid,
      input.providerId
    );
    match = {
      ok: true,
      identityId: identity.identityId,
      accountWid: identity.addressBookWid,
      phoneNumber: identity.phoneNumber ?? null
    };
  }
  return sessionLinkerReadyIdentitySchema.parse({
    accountId: accountId ?? null,
    match
  });
}
