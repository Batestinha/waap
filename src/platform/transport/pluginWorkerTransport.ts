import { randomUUID } from 'node:crypto';
import type { Channel } from '../pluginRuntime/worker/channel';
import { currentBotSendOrigin, withBotSendOrigin } from '../delivery/sendOrigin';
import { currentPaceTier, requiresFreshGroupEvidence, runWithPaceTier, withFreshGroupEvidence } from './paceGate';
import { CREW_RESERVED_PRIVATE_SEND, HOST_AUTHENTICATION_CODE_SEND, markPrivateMessageNewcomer,
  markPrivateMessageRequester, setActivePrivateMessageSafety } from './privateMessageSafety';
import { TRANSPORT_METHOD_NAMES, UNSERVED_TRANSPORT_METHOD_NAMES } from './capabilities';
import type { TransportAdapter, TransportEventHandlers } from './transportTypes';
import * as errors from './transportErrors';

const methods = new Set<string>([...TRANSPORT_METHOD_NAMES, 'getTransportStatus']);
for (const name of ['start', 'stop', ...UNSERVED_TRANSPORT_METHOD_NAMES]) methods.delete(name);

// A replacement may verify the binding and reconcile provider-owned receipts at the
// drain barrier. Do not let readiness hooks send messages or mutate WhatsApp before commit.
const preparationMethods = new Set<string>([
  'getTransportStatus', 'getAppStateStatus', 'getCurrentBotWid', 'getContactAliases',
  'getKnownContacts', 'isKnownContact', 'getPollSendReceipt', 'getPollVotes',
  'releasePollSendReceiptsByOwner', 'reactivatePollSendHistoryOwner'
]);

function context(args: any[]) {
  return {
    tier: currentPaceTier(), origin: currentBotSendOrigin(), fresh: requiresFreshGroupEvidence(),
    // Symbols on host-created options never come from the plugin's JSON options.
    auth: args.findIndex(value => value?.[HOST_AUTHENTICATION_CODE_SEND] === true),
    reserved: args.findIndex(value => value?.[CREW_RESERVED_PRIVATE_SEND] === true)
  };
}

export function serveTransport(channel: Channel, transport: TransportAdapter,
  allowed: () => boolean, preparing: () => boolean) {
  const running = new Set<Promise<unknown>>();
  channel.handle('transport', async (name: keyof TransportAdapter, args: any[], ctx: ReturnType<typeof context>, abort?: string) => {
    if (!methods.has(name) || (!allowed() && !(preparing() && preparationMethods.has(name)))) {
      throw new Error('Inactive worker or unavailable transport operation');
    }
    const fn = transport[name];
    if (typeof fn !== 'function') throw new Error('Unsupported transport operation ' + name);
    if (ctx.auth >= 0) args[ctx.auth][HOST_AUTHENTICATION_CODE_SEND] = true;
    if (ctx.reserved >= 0) args[ctx.reserved][CREW_RESERVED_PRIVATE_SEND] = true;
    const controller = new AbortController();
    const forget = abort ? channel.handle('abort:' + abort, () => controller.abort()) : undefined;
    if (abort) args[1].signal = controller.signal;
    const invoke = () => Reflect.apply(fn, transport, args);
    const fresh = () => ctx.fresh ? withFreshGroupEvidence(invoke) : invoke();
    const work = Promise.resolve().then(() => withBotSendOrigin(ctx.origin, () => ctx.tier ? runWithPaceTier(ctx.tier, fresh) : fresh()));
    running.add(work);
    try { return await work; } finally { running.delete(work); forget?.(); }
  });
  channel.handle('requester', (chatId: string) => { if (allowed()) return markPrivateMessageRequester(chatId); });
  channel.handle('newcomer', (chatId: string) => { if (allowed()) return markPrivateMessageNewcomer(chatId); });
  return () => Promise.allSettled([...running]);
}

/** Only the persistent process may connect or disconnect the account. */
export function workerTransport(channel: Channel): TransportAdapter {
  setActivePrivateMessageSafety({
    markRequester: id => channel.call('requester', id),
    markNewcomer: id => channel.call('newcomer', id)
  });
  const result = Object.create(null);
  result.start = async (handlers: TransportEventHandlers) => {
    for (const [name, handler] of Object.entries(handlers)) channel.handle('event:' + name, handler);
    await channel.call('attach', Object.keys(handlers));
  };
  result.stop = async () => {};
  for (const name of methods) {
    result[name] = async (...args: any[]) => {
      const signal: AbortSignal | undefined = args[1]?.signal;
      signal?.throwIfAborted();
      const id = signal && randomUUID();
      if (signal) args[1] = { ...args[1], signal: undefined };
      const abort = () => { void channel.call('abort:' + id).catch(() => undefined); };
      signal?.addEventListener('abort', abort, { once: true });
      try { return await channel.call('transport', name, args, context(args), id); }
      catch (error) {
        // Delivery retry decisions use instanceof, including definite vs unknown outcomes.
        if (error instanceof Error && Object.hasOwn(errors, error.name)) {
          const cls = errors[error.name as keyof typeof errors];
          if (cls.prototype instanceof Error) Object.setPrototypeOf(error, cls.prototype);
        }
        throw error;
      } finally { signal?.removeEventListener('abort', abort); }
    };
  }
  return result;
}
