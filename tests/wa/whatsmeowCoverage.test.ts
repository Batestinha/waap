import { describe, expect, it, vi } from 'vitest';
import type { AppConfig } from '../../src/platform/config/runtimeConfig';
import {
  BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES,
  BAILEYS_OWNED_TRANSPORT_METHOD_NAMES,
  TRANSPORT_LIFECYCLE_METHOD_NAME_SET,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES,
  WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET
} from '../../src/platform/transport/capabilities';
import { WhatsmeowRpcAdapter } from '../../src/platform/transport/whatsmeowRpcAdapter';

/**
 * No loss of function when Baileys goes: whatsmeow advertises every operation Baileys served, and
 * really implements each one it advertises (none answers "does not support").
 */
describe('whatsmeow covers every operation Baileys served', () => {
  it('advertises every Baileys operation, and none is fixed to Baileys', () => {
    expect(BAILEYS_OWNED_TRANSPORT_METHOD_NAMES).toEqual([]);
    const missing = BAILEYS_FEATURE_TRANSPORT_METHOD_NAMES.filter((name) => !WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAME_SET.has(name));
    expect(missing).toEqual([]);
  });

  it('implements every operation it advertises', async () => {
    const daemonReached = new Error('reached the daemon');
    const fetchImpl = vi.fn<typeof fetch>(async () => { throw daemonReached; });
    const adapter = new WhatsmeowRpcAdapter({
      WHATSAPP_ACCOUNT_ID: 'coverage', WA_PAIRING_PHONE_NUMBER: '', WA_WHATSMEOW_COMMAND: 'whatsmeow'
    } as unknown as AppConfig, { spawnDaemon: false, fetchImpl, baseUrl: 'http://127.0.0.1:32145', legacyCommunityLedgerDirectory: '' });
    const unsupported: string[] = [];
    for (const name of WHATSMEOW_HYBRID_TRANSPORT_METHOD_NAMES) {
      if (TRANSPORT_LIFECYCLE_METHOD_NAME_SET.has(name)) continue;
      const method = (adapter as unknown as Record<string, unknown>)[name];
      if (typeof method !== 'function') {
        unsupported.push(`${name} (missing)`);
        continue;
      }
      // Arguments only need to get past the method's own entry; a validation error is fine.
      const args = ['120363000000000001@g.us', '120363000000000002@g.us', {}, {}, {}];
      const failure = await Promise.resolve()
        .then(() => (method as (...values: unknown[]) => unknown).apply(adapter, args))
        .then(() => undefined, (error: unknown) => error);
      if (failure instanceof Error && /does not support/.test(failure.message)) unsupported.push(name);
    }
    expect(unsupported).toEqual([]);
  });
});
