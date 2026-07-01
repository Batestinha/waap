import { loadRuntimeEnv } from '../../platform/config/env';
import { parseAppConfigInput } from '../../platform/config/runtimeConfig';
import { WhatsappWebJsAdapter } from '../../platform/transport/whatsappAdapter';
import type { TransportAdapter, TransportQrCode } from '../../platform/transport/transportTypes';

type ParentMessage = {
  type: 'requestPairingCode';
  phoneNumber: string;
  showNotification?: boolean | undefined;
  intervalMs?: number | undefined;
} | {
  type: 'stop';
};

type ChildMessage = {
  type: 'started';
} | {
  type: 'qr';
  qr: TransportQrCode;
} | {
  type: 'pairingCode';
  code: string;
  receivedAt: string;
  expiresAt: string;
} | {
  type: 'pairingCodeError';
  message: string;
} | {
  type: 'ready';
  botWid: string;
} | {
  type: 'unpaired';
  previousWid: string;
} | {
  type: 'disconnected';
  reason: string;
} | {
  type: 'log';
  message: string;
} | {
  type: 'error';
  message: string;
};

let transport: TransportAdapter | null = null;
let stopping = false;
const mode = process.env.SESSION_LINKER_MODE === 'unlink' ? 'unlink' : 'link';

async function main(): Promise<void> {
  const loaded = loadRuntimeEnv(process.env);
  const config = parseAppConfigInput({
    ...loaded.env,
    ...process.env,
    ENABLE_WHATSAPP_RUNTIME: true,
    WA_AUTH_STRATEGY: process.env.WA_AUTH_STRATEGY || 'local',
    WA_LOCAL_AUTH_PATH: process.env.WA_LOCAL_AUTH_PATH || '/app/data/wwebjs_auth',
    WA_LINK_METHOD: 'qr',
    WA_PAIRING_CODE_INTERVAL_MS: process.env.WA_PAIRING_CODE_INTERVAL_MS || '180000'
  });
  transport = new WhatsappWebJsAdapter(config);
  send({ type: 'started' });
  await transport.start({
    onQrCode: (qr) => {
      if (mode === 'unlink') {
        send({ type: 'error', message: 'No linked WhatsApp session was available to unlink.' });
        void shutdown(1);
        return;
      }
      send({ type: 'qr', qr });
    },
    onPairingCode: (code) => {
      const receivedAt = new Date();
      send({
        type: 'pairingCode',
        code,
        receivedAt: receivedAt.toISOString(),
        expiresAt: new Date(receivedAt.getTime() + config.WA_PAIRING_CODE_INTERVAL_MS).toISOString()
      });
    },
    onPairingCodeError: (message) => send({ type: 'pairingCodeError', message }),
    onReady: async (botWid) => {
      if (mode === 'unlink') {
        if (!transport?.unpair) {
          throw new Error('Current transport does not support WhatsApp unpair.');
        }
        await transport.unpair();
        send({ type: 'unpaired', previousWid: botWid });
        process.exit(0);
        return;
      }
      send({ type: 'ready', botWid });
      await stopTransport();
      process.exit(0);
    },
    onDisconnected: (reason) => send({ type: 'disconnected', reason })
  });
}

process.on('message', (message: ParentMessage) => {
  void handleParentMessage(message).catch((error) => {
    send({ type: 'error', message: errorMessage(error) });
  });
});

process.once('SIGINT', () => {
  void shutdown(0);
});

process.once('SIGTERM', () => {
  void shutdown(0);
});

void main().catch((error) => {
  send({ type: 'error', message: errorMessage(error) });
  process.exitCode = 1;
});

async function handleParentMessage(message: ParentMessage): Promise<void> {
  if (message.type === 'stop') {
    await shutdown(0);
    return;
  }
  if (message.type === 'requestPairingCode') {
    if (!transport?.requestPairingCode) {
      throw new Error('Current transport does not support pairing-code requests.');
    }
    await transport.requestPairingCode(message.phoneNumber, message.showNotification, message.intervalMs);
  }
}

async function shutdown(code: number): Promise<void> {
  await stopTransport();
  process.exit(code);
}

async function stopTransport(): Promise<void> {
  if (stopping) {
    return;
  }
  stopping = true;
  if (transport) {
    await transport.stop();
    transport = null;
  }
}

function send(message: ChildMessage): void {
  if (process.send) {
    process.send(message);
    return;
  }
  console.log(JSON.stringify(message));
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}
