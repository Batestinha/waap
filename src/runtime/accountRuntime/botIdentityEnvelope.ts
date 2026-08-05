import { mentionWids, type NormalizedMessage } from '../../platform/transport/transportTypes';

export async function messageMentionsIdentity(input: {
  message: Pick<NormalizedMessage, 'mentions'>;
  targetIdentityId?: string | undefined;
  resolveIdentityId: (wid: string) => Promise<string>;
  onResolutionError?: ((error: unknown, wid: string) => void) | undefined;
}): Promise<boolean> {
  if (!input.targetIdentityId) {
    return false;
  }

  const mentionedIdentityIds = await Promise.all(mentionWids(input.message).map(async (wid) => {
    try {
      return await input.resolveIdentityId(wid);
    } catch (error) {
      input.onResolutionError?.(error, wid);
      return undefined;
    }
  }));
  return mentionedIdentityIds.some((identityId) => identityId === input.targetIdentityId);
}
