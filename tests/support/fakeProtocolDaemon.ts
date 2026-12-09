import {
  fromBridgeWireNode,
  toBridgeWireNode,
  type BridgeWireNode
} from '../../src/platform/transport/protocol/bridgeProtocolSocket';
import type { ProtocolNode } from '../../src/platform/transport/protocol/protocolNode';
import {
  protocolIqErrorCode,
  type ProtocolGroupMetadata
} from '../../src/platform/transport/protocol/protocolSocket';

/**
 * A stand-in for the whatsmeow daemon's protocol endpoints (/v1/health, /v1/protocol/iq,
 * /v1/protocol/privacy-token, /v1/community-mutation-ledger). `answer` plays WhatsApp: it gets each
 * request stanza and returns the response, or throws an error carrying WhatsApp's code (a
 * ProtocolIqError, or a Baileys-style error whose `data` is the code) to send back an IQ error.
 */
export interface FakeProtocolDaemonOptions {
  answer: (node: ProtocolNode) => ProtocolNode | Promise<ProtocolNode>;
  userJid?: string | undefined;
  lid?: string | undefined;
  ready?: boolean | undefined;
  /**
   * The device is paired (the daemon reports its account even while it is not ready, as the real daemon
   * does while a paired session connects). Defaults to `ready`.
   */
  paired?: boolean | undefined;
  privacyTokens?: Map<string, Uint8Array> | undefined;
  ledgerPayload?: string | undefined;
  /**
   * Other daemon routes, as `METHOD /path` → JSON response. A JSON request arrives parsed; a raw one as
   * `{ raw, query }`. A handler may return a Response to choose the status itself.
   */
  routes?: Record<string, (body: unknown) => unknown> | undefined;
}

export interface FakeProtocolDaemon {
  fetchImpl: typeof fetch;
  /** Every stanza sent through /v1/protocol/iq, as the daemon received it. */
  sent: ProtocolNode[];
  /** The wire bodies, exactly as posted. */
  wire: Array<{ node: BridgeWireNode; timeoutMs: number }>;
  ledgerWrites: string[];
  privacyTokenReads: string[];
  calls: string[];
  state: { ready: boolean; paired: boolean; ledgerPayload: string | undefined };
}

export function fakeProtocolDaemon(options: FakeProtocolDaemonOptions): FakeProtocolDaemon {
  const daemon: FakeProtocolDaemon = {
    fetchImpl: undefined as unknown as typeof fetch,
    sent: [],
    wire: [],
    ledgerWrites: [],
    privacyTokenReads: [],
    calls: [],
    state: { ready: options.ready ?? true, paired: options.paired ?? options.ready ?? true, ledgerPayload: options.ledgerPayload }
  };
  // The live daemon reports its account without the device, the platform way (platformUserWid).
  const userJid = options.userJid ?? '351900000009@c.us';
  daemon.fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input instanceof Request ? input.url : input));
    const method = (init?.method ?? 'GET').toUpperCase();
    const route = `${method} ${url.pathname}`;
    daemon.calls.push(route);
    const contentType = new Headers(init?.headers).get('content-type') ?? '';
    const body = init?.body === undefined || init.body === null
      ? undefined
      : contentType.includes('application/json')
        ? JSON.parse(String(init.body)) as Record<string, unknown>
        : { raw: init.body as Uint8Array, query: Object.fromEntries(url.searchParams) };
    switch (route) {
      case 'GET /v1/health':
        return json({
          ok: true,
          ready: daemon.state.ready,
          ...(daemon.state.ready || daemon.state.paired ? { userJid, ...(options.lid ? { lid: options.lid } : {}) } : {})
        });
      case 'POST /v1/protocol/iq': {
        const wire = body as { node: BridgeWireNode; timeoutMs: number };
        daemon.wire.push(wire);
        const node = fromBridgeWireNode(wire.node);
        daemon.sent.push(node);
        try {
          const response = await options.answer(node);
          return json({ node: toBridgeWireNode(response) });
        } catch (error) {
          const code = protocolIqErrorCode(error);
          if (code === undefined) {
            return json({ error: 'daemon failure', message: error instanceof Error ? error.message : String(error) }, 502);
          }
          return json({ error: { code, text: error instanceof Error ? error.message : 'error' } });
        }
      }
      case 'POST /v1/protocol/privacy-token': {
        const jid = String((body as { jid?: unknown }).jid);
        daemon.privacyTokenReads.push(jid);
        const token = options.privacyTokens?.get(jid);
        return json(token ? { token: Buffer.from(token).toString('base64') } : {});
      }
      case 'GET /v1/community-mutation-ledger':
        return json({ payload: daemon.state.ledgerPayload ?? null });
      case 'PUT /v1/community-mutation-ledger': {
        const payload = String((body as { payload?: unknown }).payload);
        daemon.ledgerWrites.push(payload);
        daemon.state.ledgerPayload = payload;
        return json({ ok: true });
      }
      default: {
        const handler = options.routes?.[route];
        if (handler) {
          const response = await handler(body);
          return response instanceof Response ? response : json(response ?? { ok: true });
        }
        return json({ error: `fake daemon has no route ${route}` }, 404);
      }
    }
  }) as typeof fetch;
  return daemon;
}

function json(value: unknown, status = 200): Response {
  return new Response(JSON.stringify(value), { status, headers: { 'content-type': 'application/json' } });
}

export function isGroupMetadataQuery(node: ProtocolNode): boolean {
  const child = Array.isArray(node.content) ? node.content[0] : undefined;
  return node.attrs.xmlns === 'w:g2' && node.attrs.type === 'get' && child?.tag === 'query';
}

/** The interactive `w:g2` query result WhatsApp sends for a group, from its parsed metadata. */
export function groupMetadataResultNode(requestId: string, metadata: Partial<ProtocolGroupMetadata> & { id: string }): ProtocolNode {
  const children: ProtocolNode[] = (metadata.participants ?? []).map((participant) => ({
    tag: 'participant',
    attrs: {
      jid: participant.id,
      ...(participant.admin ? { type: participant.admin } : {}),
      ...(participant.phoneNumber ? { phone_number: participant.phoneNumber } : {}),
      ...(participant.lid ? { lid: participant.lid } : {})
    }
  }));
  if (metadata.linkedParent) children.push({ tag: 'linked_parent', attrs: { jid: metadata.linkedParent } });
  if (metadata.isCommunity) children.push({ tag: 'parent', attrs: {} });
  if (metadata.isCommunityAnnounce) children.push({ tag: 'default_sub_group', attrs: {} });
  if (metadata.announce) children.push({ tag: 'announcement', attrs: {} });
  if (metadata.restrict) children.push({ tag: 'locked', attrs: {} });
  if (metadata.joinApprovalMode) {
    children.push({ tag: 'membership_approval_mode', attrs: {}, content: [{ tag: 'group_join', attrs: { state: 'on' } }] });
  }
  if (metadata.desc !== undefined) {
    children.push({
      tag: 'description',
      attrs: { ...(metadata.descId ? { id: metadata.descId } : {}) },
      content: [{ tag: 'body', attrs: {}, content: Buffer.from(metadata.desc) }]
    });
  }
  return {
    tag: 'iq',
    attrs: { id: requestId, type: 'result', from: metadata.id },
    content: [{
      tag: 'group',
      attrs: {
        id: metadata.id.replace(/@g\.us$/, ''),
        subject: metadata.subject ?? '',
        ...(metadata.owner ? { creator: metadata.owner } : {}),
        ...(metadata.creation !== undefined ? { creation: String(metadata.creation) } : {}),
        ...(metadata.addressingMode === 'lid' ? { addressing_mode: 'lid' } : {})
      },
      content: children
    }]
  };
}

/**
 * Answers the daemon's stanzas with a Baileys-style test socket (`query` and `groupMetadata`), the
 * same simulated WhatsApp the Baileys adapter tests use, so one scenario can run on both providers.
 */
export function answerWithBaileysStyleSocket(socket: {
  query: (node: never) => Promise<unknown>;
  groupMetadata: (jid: string) => Promise<unknown>;
}): (node: ProtocolNode) => Promise<ProtocolNode> {
  return async (node) => {
    if (isGroupMetadataQuery(node)) {
      const metadata = await socket.groupMetadata(node.attrs.to ?? '') as ProtocolGroupMetadata;
      return groupMetadataResultNode(node.attrs.id ?? '', metadata);
    }
    return await socket.query(node as never) as ProtocolNode;
  };
}
