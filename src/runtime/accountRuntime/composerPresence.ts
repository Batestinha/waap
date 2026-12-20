import type { z } from 'zod';
import type { IdentityAddressService } from '../../platform/identity/identityAddressService';
import type { composerPresenceKind } from '../../platform/operatorConsole/whatsappOperations';
import type { GroupSnapshotCache } from '../../platform/transport/groupSnapshotCache';
import type { GroupCapabilities, TransportAdapter } from '../../platform/transport/transportTypes';

export async function sendComposerPresence(input: {
  config: { WHATSAPP_ACCOUNT_ID: string };
  groupSnapshots: Pick<GroupSnapshotCache, 'get'>;
  identityAddresses: Pick<IdentityAddressService, 'resolvePersistedStableIdentities'>;
  transport: Pick<TransportAdapter, 'operateChat'>;
}, chatId: string, kind: z.infer<typeof composerPresenceKind>): Promise<void> {
  try {
    let target = chatId;
    if (chatId.endsWith('@g.us')) {
      const snapshot = await input.groupSnapshots.get(input.config.WHATSAPP_ACCOUNT_ID, 'getGroupCapabilities', chatId);
      const capabilities = snapshot?.value as GroupCapabilities | undefined;
      if (capabilities?.canSend !== true) return;
    } else {
      const [identity] = await input.identityAddresses.resolvePersistedStableIdentities([chatId]);
      target = identity?.resolution.deliveryChatId ?? chatId;
    }
    await input.transport.operateChat?.(target, { kind });
  } catch {
    // Composer activity is ephemeral and the message has its own admission path.
  }
}
