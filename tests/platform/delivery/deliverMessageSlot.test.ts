import { MockTransportAdapter } from '../../support/mockTransport';
import type { PrismaClient } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { bindMessageSlotDelivery } from '../../../src/platform/delivery/deliverMessageSlot';
import type { OutboundSendResult, TransportAdapter } from '../../../src/platform/transport/transportTypes';

const deps = {
  db: {} as PrismaClient,
  runtimeBindingId: 'runtime-1',
  whatsAppAccountId: 'account-1'
};

function routedTransport(): { transport: TransportAdapter; core: object; sent: () => number } {
  let calls = 0;
  const core = Object.assign(new MockTransportAdapter(), {
    async invoke(): Promise<OutboundSendResult> {
      calls += 1;
      return { messageId: 'm1', remoteChatId: '1@lid', ack: 1 };
    }
  });
  const router = new Proxy(core, {
    get(target, property, receiver) {
      if (property === 'sendText') return () => target.invoke();
      return Reflect.get(target, property, receiver);
    }
  });
  const capture = {
    sendText(chatId: string, text: string, options?: Parameters<TransportAdapter['sendText']>[2]): Promise<OutboundSendResult> {
      return router.sendText(chatId, text, options);
    }
  };
  const archive = new Proxy(router, {
    get(target, property) {
      if (property === 'sendText') return capture.sendText.bind(capture);
      const value = Reflect.get(target, property, target);
      return typeof value === 'function' ? value.bind(target) : value;
    }
  });
  return { transport: archive, core, sent: () => calls };
}

describe('bindMessageSlotDelivery', () => {
  it('sends a login code through the routed transport once', async () => {
    const { transport, core, sent } = routedTransport();
    const bound = bindMessageSlotDelivery(transport, deps);

    const result = await bound.sendText('1@lid', 'code', { sensitiveContent: 'authentication-code' });

    expect(result.messageId).toBe('m1');
    expect(sent()).toBe(1);
    expect(Object.prototype.hasOwnProperty.call(core, 'sendText')).toBe(false);
  });

  it('leaves a plain transport method in place', async () => {
    let calls = 0;
    const transport = Object.assign(new MockTransportAdapter(), {
      async sendText(): Promise<OutboundSendResult> {
        calls += 1;
        return { messageId: 'plain' };
      }
    });
    const original = transport.sendText;
    const bound = bindMessageSlotDelivery(transport, deps);

    await bound.sendText('1@lid', 'hello');

    expect(calls).toBe(1);
    expect(transport.sendText).toBe(original);
  });
});
