import { loadRuntimeEnv } from '../../platform/config/env';
import { parseAppConfigInput } from '../../platform/config/runtimeConfig';
import { createRuntimeTransport } from '../../platform/transport/factory';
import { DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY } from '../../platform/transport/groupControlGovernor';
import { acknowledgedPairingCodeValue } from '../../platform/transport/pairingCode';
import type { TransportAdapter, TransportProviderRuntimeId, TransportQrCode, TransportReadyInfo } from '../../platform/transport/transportTypes';
import {
  linkerTargetIsReady,
  startSessionLinkerTransport,
  waitForSessionLinkerProviderCommand
} from './targetProvider';
import { stopSessionLinkerTransport } from './transportShutdown';
import { IdentityAddressService } from '../../platform/identity/identityAddressService';
import { prisma } from '../../platform/db/prisma';
import {
  resolveSessionLinkerReadyIdentity,
  type SessionLinkerReadyIdentity
} from './readyIdentity';

type ParentMessage = {
  type: 'requestPairingCode';
  requestId: string;
  providerId?: TransportProviderRuntimeId | undefined;
  phoneNumber: string;
  showNotification?: boolean | undefined;
  intervalMs?: number | undefined;
} | {
  type: 'clearAuth';
  providerId?: TransportProviderRuntimeId | undefined;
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
  requestId?: string | undefined;
  providerId?: TransportProviderRuntimeId | undefined;
  code: string;
  receivedAt: string;
  expiresAt: string;
} | {
  type: 'pairingCodeError';
  requestId?: string | undefined;
  message: string;
} | {
  type: 'ready';
  botWid: string;
  identity: SessionLinkerReadyIdentity;
  providerId?: TransportProviderRuntimeId | undefined;
  displayName?: string | undefined;
} | {
  type: 'unpaired';
  providerId?: TransportProviderRuntimeId | undefined;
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
let transportStart: Promise<void> | undefined;
let stopping = false;
let lastPairingCodeEmission: string | undefined;
let lastPairingCodeErrorEmission: string | undefined;
let activePairingCodeRequestId: string | undefined;
let pairingCodeIntervalMs = 180000;
const mode = process.env.SESSION_LINKER_MODE === 'unlink' ? 'unlink' : 'link';
const targetProviderId = normalizeProviderId(process.env.SESSION_LINKER_PROVIDER_ID);
const targetAccountId = process.env.SESSION_LINKER_WHATSAPP_ACCOUNT_ID?.trim() || undefined;
const TRANSPORT_STOP_TIMEOUT_MS = 5000;

async function main(): Promise<void> {
  const loaded = loadRuntimeEnv(process.env);
  const config = parseAppConfigInput({
    ...loaded.env,
    ...process.env,
    WA_AUTH_STRATEGY: process.env.WA_AUTH_STRATEGY || 'local',
    WA_LOCAL_AUTH_PATH: process.env.WA_LOCAL_AUTH_PATH || '',
    WA_LINK_METHOD: 'qr',
    WA_PAIRING_CODE_INTERVAL_MS: process.env.WA_PAIRING_CODE_INTERVAL_MS || '180000'
  });
  pairingCodeIntervalMs = config.WA_PAIRING_CODE_INTERVAL_MS;
  const identityAddresses = new IdentityAddressService(undefined, config.WA_PRIMARY_TRANSPORT_PROVIDER);
  transport = createRuntimeTransport(config, {
    expectedAccountPhoneNumber: config.WA_PAIRING_PHONE_NUMBER || undefined,
    createNewWhatsmeowDevice: mode === 'link' && !targetAccountId,
    identityAddresses,
    groupControlPolicy: () => DEFAULT_GROUP_CONTROL_GOVERNOR_POLICY,
    providerEventModes: {
      ...(mode === 'link' && targetProviderId === 'baileys' ? { baileys: 'full' as const } : {}),
      ...(mode === 'link' && targetProviderId === 'web' ? { web: 'full' as const } : {})
    }
  });
  identityAddresses.bindSource(transport);
  transportStart = startSessionLinkerTransport({
    transport,
    mode,
    targetProviderId,
    primaryProviderId: config.WA_PRIMARY_TRANSPORT_PROVIDER,
    handlers: {
      onQrCode: (qr) => {
        if (mode === 'unlink') {
          if (targetProviderId) {
            return;
          }
          send({ type: 'error', message: 'No linked WhatsApp session was available to unlink.' });
          void shutdown(1);
          return;
        }
        send({ type: 'qr', qr });
      },
      onPairingCode: (code, providerId) => sendPairingCode(code, providerId, activePairingCodeRequestId),
      onPairingCodeError: (message) => sendPairingCodeError(message, activePairingCodeRequestId),
      onReady: async (botWid, info) => {
        if (mode === 'unlink') {
          if (targetProviderId) {
            return;
          }
          if (!transport?.unpair) {
            throw new Error('Current transport does not support WhatsApp unpair.');
          }
          await transport.unpair();
          send({ type: 'unpaired', previousWid: botWid });
          process.exit(0);
          return;
        }
        const providerId = info?.providerId ?? config.WA_PRIMARY_TRANSPORT_PROVIDER;
        const identity = await resolveSessionLinkerReadyIdentity({
          db: prisma,
          identityAddresses,
          ...(targetAccountId ? { accountId: targetAccountId } : {}),
          observedWid: botWid,
          providerId
        });
        send({ type: 'ready', botWid, identity, ...readyInfoPayload(info) });
        if (!linkerTargetIsReady(targetProviderId, info?.providerId)) {
          return;
        }
        await stopTransport();
        process.exit(0);
      },
      onDisconnected: (reason) => send({ type: 'disconnected', reason })
    }
  });
  send({ type: 'started' });
  await transportStart;
  if (mode === 'unlink' && targetProviderId) {
    await unlinkProvider(targetProviderId);
  }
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
  // A failed start leaves the transport's daemon and event stream holding the process open, and the console counts a
  // live linker as linking: an operator's next step would wait out its whole timeout (12-06). Exit as a one-shot.
  void shutdown(1);
});

async function handleParentMessage(message: ParentMessage): Promise<void> {
  if (message.type === 'stop') {
    await shutdown(0);
    return;
  }
  if (message.type === 'clearAuth') {
    const currentTransport = await requireStartedTransport();
    if (message.providerId && currentTransport.requestProviderUnpair) {
      const previousWid = await providerWid(message.providerId);
      await currentTransport.requestProviderUnpair(message.providerId);
      send({ type: 'unpaired', providerId: message.providerId, previousWid: previousWid ?? message.providerId });
      await shutdown(0);
      return;
    }
    if (!currentTransport.unpair) {
      throw new Error('Current transport does not support clearing WhatsApp auth.');
    }
    const previousWid = await currentTransport.getCurrentBotWid?.().catch(() => '') ?? '';
    await currentTransport.unpair();
    send({ type: 'unpaired', previousWid });
    await shutdown(0);
    return;
  }
  if (message.type === 'requestPairingCode') {
    activePairingCodeRequestId = message.requestId;
    try {
      const currentTransport = await requirePairingCodeTransport(message.providerId);
      if (message.providerId && currentTransport.requestProviderPairingCode) {
        const code = await currentTransport.requestProviderPairingCode(
          message.providerId,
          message.phoneNumber,
          message.showNotification,
          message.intervalMs
        );
        if (!code) {
          throw new Error(`${message.providerId} did not return an acknowledged WhatsApp pairing code.`);
        }
        sendPairingCode(code, message.providerId, message.requestId);
        return;
      }
      if (!currentTransport.requestPairingCode) {
        throw new Error('Current transport does not support pairing-code requests.');
      }
      const code = acknowledgedPairingCodeValue(
        message.providerId ?? 'default',
        await currentTransport.requestPairingCode(message.phoneNumber, message.showNotification, message.intervalMs)
      );
      if (!code) {
        throw new Error('WhatsApp transport did not return an acknowledged pairing code.');
      }
      sendPairingCode(code, message.providerId, message.requestId);
    } catch (error) {
      sendPairingCodeError(errorMessage(error), message.requestId);
    } finally {
      if (activePairingCodeRequestId === message.requestId) {
        activePairingCodeRequestId = undefined;
      }
    }
  }
}

async function requireStartedTransport(): Promise<TransportAdapter> {
  if (transportStart) {
    await transportStart;
  }
  if (!transport) {
    throw new Error('Current transport does not support pairing-code requests.');
  }
  return transport;
}

async function requirePairingCodeTransport(
  providerId?: TransportProviderRuntimeId | undefined
): Promise<TransportAdapter> {
  if (!providerId) {
    return requireStartedTransport();
  }
  if (!transport || !transportStart) {
    throw new Error('Current transport does not support pairing-code requests.');
  }
  await waitForSessionLinkerProviderCommand({
    transport,
    transportStart,
    providerId
  });
  return transport;
}

function sendPairingCode(
  code: string,
  providerId?: TransportProviderRuntimeId | undefined,
  requestId?: string | undefined
): void {
  const emissionKey = `${requestId ?? 'unsolicited'}:${providerId ?? 'default'}:${code}`;
  if (lastPairingCodeEmission === emissionKey) {
    return;
  }
  lastPairingCodeEmission = emissionKey;
  const receivedAt = new Date();
  send({
    type: 'pairingCode',
    ...(requestId ? { requestId } : {}),
    ...(providerId ? { providerId } : {}),
    code,
    receivedAt: receivedAt.toISOString(),
    expiresAt: new Date(receivedAt.getTime() + pairingCodeIntervalMs).toISOString()
  });
}

function sendPairingCodeError(message: string, requestId?: string | undefined): void {
  const emissionKey = `${requestId ?? 'unsolicited'}:${message}`;
  if (lastPairingCodeErrorEmission === emissionKey) {
    return;
  }
  lastPairingCodeErrorEmission = emissionKey;
  send({
    type: 'pairingCodeError',
    ...(requestId ? { requestId } : {}),
    message
  });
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
  const currentTransport = transport;
  transport = null;
  transportStart = undefined;
  if (!currentTransport) {
    return;
  }
  const result = await stopSessionLinkerTransport(
    () => currentTransport.stop(),
    TRANSPORT_STOP_TIMEOUT_MS
  );
  if (result.status === 'timed_out') {
    send({
      type: 'log',
      message: `WhatsApp linker transport stop exceeded ${TRANSPORT_STOP_TIMEOUT_MS}ms; forcing one-shot linker exit.`
    });
  } else if (result.status === 'failed') {
    send({
      type: 'log',
      message: `WhatsApp linker transport stop failed; forcing one-shot linker exit: ${errorMessage(result.error)}`
    });
  }
}

async function unlinkProvider(providerId: TransportProviderRuntimeId): Promise<void> {
  if (!transport?.requestProviderUnpair) {
    throw new Error('Current transport does not support provider-specific WhatsApp unpair.');
  }
  const previousWid = await providerWid(providerId);
  await transport.requestProviderUnpair(providerId);
  send({ type: 'unpaired', providerId, previousWid: previousWid ?? providerId });
  await stopTransport();
  process.exit(0);
}

async function providerWid(providerId: TransportProviderRuntimeId): Promise<string | undefined> {
  const status = await transport?.getTransportStatus?.().catch(() => undefined);
  return status?.components.find((component) => component.providerId === providerId)?.userWid;
}

function send(message: ChildMessage): void {
  if (process.send) {
    process.send(message);
    return;
  }
  console.log(JSON.stringify(message));
}

function readyInfoPayload(info: TransportReadyInfo | undefined): Pick<Extract<ChildMessage, { type: 'ready' }>, 'providerId' | 'displayName'> {
  const displayName = info?.displayName?.trim();
  return {
    ...(info?.providerId ? { providerId: info.providerId } : {}),
    ...(displayName ? { displayName } : {})
  };
}

function errorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function normalizeProviderId(raw: unknown): TransportProviderRuntimeId | undefined {
  const providerId = String(raw ?? '').trim();
  return providerId || undefined;
}
