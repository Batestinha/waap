import type { ProtocolNode } from './protocolNode';
import {
  assertNodeErrorFree,
  extractGroupMetadata,
  groupMetadataQuery,
  ProtocolIqError,
  type ProtocolGroupMetadata,
  type ProtocolSocket,
  type ProtocolSocketUser
} from './protocolSocket';
import { createMessageTagGenerator } from './protocolNode';

/** A node as the whatsmeow daemon's protocol bridge carries it in JSON (see protocol_bridge.go). */
export interface BridgeWireNode {
  tag: string;
  attrs: Record<string, string>;
  children?: BridgeWireNode[] | undefined;
  bytes?: string | undefined;
  text?: string | undefined;
}

export interface BridgeIqResponse {
  node?: BridgeWireNode | undefined;
  error?: { code: number; text: string; node?: BridgeWireNode | undefined } | undefined;
}

/** WhatsApp's own default for a request without a timeout of its own. */
export const PROTOCOL_QUERY_DEFAULT_TIMEOUT_MS = 60_000;

export function toBridgeWireNode(node: ProtocolNode): BridgeWireNode {
  const attrs: Record<string, string> = {};
  for (const [key, value] of Object.entries(node.attrs)) {
    // Undefined and null attributes are not written to the wire.
    if (value !== undefined && value !== null) {
      attrs[key] = value;
    }
  }
  const wire: BridgeWireNode = { tag: node.tag, attrs };
  const { content } = node;
  if (Array.isArray(content)) {
    wire.children = content.filter(isProtocolNodeChild).map(toBridgeWireNode);
  } else if (content instanceof Uint8Array) {
    wire.bytes = Buffer.from(content).toString('base64');
  } else if (typeof content === 'string') {
    wire.text = content;
  }
  return wire;
}

export function fromBridgeWireNode(wire: BridgeWireNode): ProtocolNode {
  const node: ProtocolNode = { tag: wire.tag, attrs: { ...wire.attrs } };
  if (wire.children) {
    node.content = wire.children.map(fromBridgeWireNode);
  } else if (wire.bytes !== undefined) {
    node.content = new Uint8Array(Buffer.from(wire.bytes, 'base64'));
  } else if (wire.text !== undefined) {
    node.content = wire.text;
  }
  return node;
}

function isProtocolNodeChild(value: unknown): value is ProtocolNode {
  return Boolean(value && typeof value === 'object' && typeof (value as { tag?: unknown }).tag === 'string');
}

export interface BridgeProtocolSocketOptions {
  user: ProtocolSocketUser | undefined;
  /** Sends one `<iq>` through POST /v1/protocol/iq. */
  sendIq(node: BridgeWireNode, timeoutMs: number): Promise<BridgeIqResponse>;
}

/** A ProtocolSocket on the whatsmeow daemon's protocol bridge. */
export function createBridgeProtocolSocket(options: BridgeProtocolSocketOptions): ProtocolSocket {
  const generateMessageTag = createMessageTagGenerator();
  const query = async (node: ProtocolNode, timeoutMs?: number): Promise<ProtocolNode> => {
    // Like WhatsApp Web, a request without an ID gets one, written into the caller's node.
    if (!node.attrs.id) {
      node.attrs.id = generateMessageTag();
    }
    const response = await options.sendIq(toBridgeWireNode(node), timeoutMs ?? PROTOCOL_QUERY_DEFAULT_TIMEOUT_MS);
    if (response.error) {
      throw new ProtocolIqError(
        response.error.code,
        response.error.text,
        response.error.node ? fromBridgeWireNode(response.error.node) : undefined
      );
    }
    if (!response.node) {
      throw new Error('The protocol bridge returned no response node.');
    }
    const result = fromBridgeWireNode(response.node);
    assertNodeErrorFree(result);
    return result;
  };
  return {
    providerId: 'whatsmeow',
    user: options.user,
    generateMessageTag,
    query,
    async groupMetadata(jid: string): Promise<ProtocolGroupMetadata> {
      return extractGroupMetadata(await query(groupMetadataQuery(jid)));
    }
  };
}
