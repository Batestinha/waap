import type { PrismaClient } from '@prisma/client';
import {
  isDefinitelyNotSentTransportError,
  TransportDeliveryError
} from '../../transport/transportErrors';
import type { OutboundSendResult, TransportAdapter } from '../../transport/transportTypes';
import type { TopomareMfaWhatsappTransport } from './service';

const LOCAL_PATH_ERROR_NAMES = new Set(['RangeError', 'TypeError', 'ReferenceError']);

export interface MfaSendFailureDisposition {
  state: 'FAILED' | 'AMBIGUOUS';
  failureCode: string;
  /** The send function itself is broken, so later login requests must stop. */
  closeLogin: boolean;
}

/**
 * Copy the provider send function before message-slot or archive wrappers run.
 * A later assignment on the transport cannot replace this binding.
 */
export function sealMfaTransport(transport: TopomareMfaWhatsappTransport): TopomareMfaWhatsappTransport {
  return Object.freeze({
    isKnownContact: transport.isKnownContact.bind(transport),
    sendText: transport.sendText.bind(transport)
  });
}

/**
 * A throw before the daemon accepted the request is a failed send.
 * An in-flight provider error stays uncertain because the code may already be on its way.
 */
export function mfaSendFailureDisposition(error: unknown): MfaSendFailureDisposition {
  if (isDefinitelyNotSentTransportError(error)) {
    return { state: 'FAILED', failureCode: boundedCode('not_sent', error.code), closeLogin: false };
  }
  if (error instanceof TransportDeliveryError) {
    return { state: 'AMBIGUOUS', failureCode: 'provider_outcome_unknown', closeLogin: false };
  }
  const name = error instanceof Error && /^[A-Za-z][A-Za-z0-9]{0,40}$/u.test(error.name)
    ? error.name
    : 'Error';
  return {
    state: 'FAILED',
    failureCode: `local_${name}`,
    closeLogin: LOCAL_PATH_ERROR_NAMES.has(name)
  };
}

/**
 * Run the production wrapper order against a router that only counts calls.
 * Login stays closed when this throws or when the router method calls itself.
 */
export async function assertMfaSendPathIsolated(): Promise<void> {
  const { createChatArchiveTransport } = await import('../../chatArchive/chatArchiveTransport');
  const { bindMessageSlotDelivery } = await import('../../delivery/deliverMessageSlot');
  let calls = 0;
  const core = {
    async invoke(): Promise<OutboundSendResult> {
      calls += 1;
      return { messageId: 'm1', remoteChatId: '1@lid', ack: 1 };
    }
  };
  const router = new Proxy(core, {
    get(target, property, receiver) {
      if (property in target) return Reflect.get(target, property, receiver);
      if (property === 'sendText') return () => target.invoke();
      if (property === 'isKnownContact') return async () => true;
      return undefined;
    }
  }) as unknown as TransportAdapter;
  const sealed = sealMfaTransport(router);
  bindMessageSlotDelivery(createChatArchiveTransport(router, {
    archive: { archiveMessageIfEligible: async () => { throw new Error('MFA send path reached the archive.'); } } as never,
    policy: async () => { throw new Error('MFA send path reached archive policy.'); }
  }), {
    db: {} as PrismaClient,
    runtimeBindingId: 'mfa-send-path',
    whatsAppAccountId: 'mfa-send-path'
  });
  const sealedResult = await sealed.sendText('1@lid', 'code', { sensitiveContent: 'authentication-code' });
  if (sealedResult.messageId !== 'm1' || calls !== 1) {
    throw new Error('MFA send path did not reach the provider once.');
  }
  calls = 0;
  const routedResult = await router.sendText('1@lid', 'code', { sensitiveContent: 'authentication-code' });
  if (routedResult.messageId !== 'm1' || calls !== 1) {
    throw new Error('MFA send path called itself.');
  }
}

function boundedCode(prefix: string, code: string): string {
  return /^[a-z0-9_]{1,48}$/u.test(code) ? `${prefix}_${code}` : prefix;
}
