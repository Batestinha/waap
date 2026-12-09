import type { BinaryNode, WASocket } from '@whiskeysockets/baileys';
import type { ProtocolNode } from './protocol/protocolNode';
import type { ProtocolGroupMetadata, ProtocolSocket } from './protocol/protocolSocket';

const wrappers = new WeakMap<WASocket, ProtocolSocket>();
const rawSockets = new WeakMap<ProtocolSocket, WASocket>();

/** The protocol view of one Baileys socket. The same socket always yields the same object. */
export function baileysProtocolSocket(socket: WASocket): ProtocolSocket {
  const existing = wrappers.get(socket);
  if (existing) {
    return existing;
  }
  const wrapper: ProtocolSocket = {
    providerId: 'baileys',
    get user() {
      return socket.user;
    },
    generateMessageTag: () => socket.generateMessageTag(),
    query: async (node, timeoutMs) => (await socket.query(node as unknown as BinaryNode, timeoutMs)) as unknown as ProtocolNode,
    groupMetadata: async (jid) => (await socket.groupMetadata(jid)) as unknown as ProtocolGroupMetadata
  };
  wrappers.set(socket, wrapper);
  rawSockets.set(wrapper, socket);
  return wrapper;
}

export function rawBaileysSocket(socket: ProtocolSocket): WASocket | undefined {
  return rawSockets.get(socket);
}
