import { randomUUID } from 'node:crypto';
import type { Permission } from 'puppeteer';
import { z } from 'zod';
import { issueTurnServers, mediaKind, runtimeRequest, type MediaKind } from './whatsappWebRuntime';

/** The engine that owns the browser applies WhatsApp Web's permissions. */
export type PermissionTarget = { setPermissions(granted: Permission[]): Promise<void> };
export type ViewerMediaContext = { browser: PermissionTarget; instance: string; connection: object; controller: boolean; primary?: boolean; primaryAudio?: boolean };
const requestSchema = z.object({ viewerId: z.string().min(1).max(128), kind: mediaKind, relayOnly: z.boolean().default(false) });
const answerSchema = z.object({ offer: z.string().min(1).max(65536) });
const ttl = 45000;
type Peer = { id: string; nativeId: string; viewerId: string; kind: MediaKind; context: ViewerMediaContext; relayOnly: boolean;
  iceServers: Awaited<ReturnType<typeof issueTurnServers>>; timer?: NodeJS.Timeout; decoded?: boolean;
  negotiated: boolean; state: 'offered' | 'answering' | 'connected' | 'restarting' };
function denied(): never { throw Object.assign(new Error('This viewer media session is no longer available.'), { statusCode: 403 }); }

export class WhatsAppWebPeers {
  private peers = new Map<string, Peer>();
  private temporary = new Set<{ viewerId: string; context: ViewerMediaContext; permission: Permission }>();
  private permissions = new WeakMap<PermissionTarget, Promise<void>>();
  constructor(private contextFor: (viewerId: string) => ViewerMediaContext | undefined,
    /** The display region of the browser the viewer's window shows. */
    private region: (viewerId: string) => Promise<{ x: number; y: number; width: number; height: number }>,
    private restoreJpeg: (viewerId: string) => void = () => {}) {}

  async create(raw: unknown) {
    const { viewerId, kind, relayOnly } = requestSchema.parse(raw);
    const context = this.contextFor(viewerId);
    if (!context || (kind !== 'display' && (!context.controller || (context.primary && !context.primaryAudio)))) denied();
    const previous = [...this.peers.values()].find(peer => peer.viewerId === viewerId && peer.kind === kind);
    if ((this.peers.size >= 12 && !previous) || (previous && kind !== 'display')) {
      throw Object.assign(new Error('This viewer already has an active media request.'), { statusCode: 409 });
    }
    // A replacement display can race cancellation during resize or a viewer remount.
    const retired = previous ? this.remove(previous) : undefined;
    const id = randomUUID();
    const peer: Peer = { id, nativeId: id, viewerId, context, kind, relayOnly, iceServers: [], negotiated: false, state: 'offered' };
    this.peers.set(peer.id, peer);
    this.arm(peer);
    try {
      await retired;
      return await this.issueConfiguration(peer);
    } catch (error) { await this.remove(peer); throw error; }
  }

  private async issueConfiguration(peer: Peer) {
    const iceServers = await issueTurnServers();
    this.check(peer.id, peer.viewerId);
    if (peer.relayOnly && !iceServers.some(s => [s.urls].flat().some(u => /^turns?:/.test(u)))) throw new Error('Relay unavailable.');
    peer.iceServers = iceServers;
    return { id: peer.id, iceServers, leaseMs: ttl, renewIceAfterMs: 480000, relayOnly: peer.relayOnly };
  }

  async restart(id: string, viewerId: string) {
    const peer = this.check(id, viewerId);
    if (peer.state !== 'connected') denied();
    peer.state = 'restarting';
    this.arm(peer);
    try {
      const configuration = await this.issueConfiguration(peer);
      if (peer.decoded) { peer.decoded = false; this.restoreJpeg(viewerId); }
      // Chromium ends existing capture tracks permanently if their permission is
      // withdrawn. Keep this controller's lease while replacing its native transport.
      const previous = this.route(peer);
      peer.nativeId = randomUUID();
      await runtimeRequest('DELETE', previous);
      this.check(id, viewerId);
      peer.state = 'offered';
      return configuration;
    } catch (error) {
      await this.remove(peer);
      throw error;
    }
  }

  async answer(id: string, viewerId: string, raw: unknown) {
    const { offer } = answerSchema.parse(raw);
    const peer = this.check(id, viewerId);
    if (peer.state !== 'offered') denied();
    peer.state = 'answering';
    const route = this.route(peer);
    try {
      const region = peer.kind === 'display' && !peer.context.primary ? await this.region(viewerId) : undefined;
      this.check(id, viewerId);
      const result = z.object({ answer: z.string().max(65536) }).parse(await runtimeRequest('POST', route, {
        kind: peer.kind, relayOnly: peer.relayOnly, offer, iceServers: peer.iceServers, region
      }));
      this.check(id, viewerId);
      peer.negotiated = true;
      await this.syncPermissions(peer.context.browser);
      this.check(id, viewerId);
      this.arm(peer);
      peer.state = 'connected';
      return result;
    } catch (error) {
      await this.remove(peer);
      // A revoke can race the runtime POST on separate sockets.
      await runtimeRequest('DELETE', route).catch(() => undefined);
      throw error;
    }
  }

  async renew(id: string, viewerId: string, decoded = false) {
    const peer = this.check(id, viewerId);
    if (!peer.negotiated) denied();
    if (peer.state === 'connected') {
      const route = this.route(peer);
      try { await runtimeRequest('PATCH', route); }
      catch (error) {
        if (peer.state === 'connected' && route === this.route(peer)) { await this.remove(peer); throw error; }
      }
      this.check(id, viewerId);
      if (peer.state === 'connected' && route === this.route(peer)) { peer.decoded = decoded && peer.kind === 'display'; this.arm(peer); }
    }
    return { leaseMs: ttl };
  }
  async close(id: string, viewerId: string) {
    const peer = this.peers.get(id);
    if (peer && peer.viewerId !== viewerId) denied();
    if (peer) await this.remove(peer);
    return { closed: true };
  }
  hasDecodedDisplay(viewerId: string) {
    return [...this.peers.values()].some(p => p.viewerId === viewerId && p.decoded);
  }
  /** Restart captures that may have sampled the old region. An outstanding offer has
   * no encoder yet. Its viewer may not even know the ID to match the reset event.
   * answer() will read the current region after the viewer sends its SDP. */
  async resetDisplay(restart: (viewerId: string, id: string) => void, only: (viewerId: string) => boolean = () => true) {
    await Promise.all([...this.peers.values()].filter(peer => peer.kind === 'display' && peer.state !== 'offered' && only(peer.viewerId)).map(async peer => {
      await this.remove(peer);
      if (this.contextFor(peer.viewerId)?.connection === peer.context.connection) restart(peer.viewerId, peer.id);
    }));
  }
  async revoke(viewerId?: string, scope: 'all' | 'control' = 'all') {
    const browsers = new Set<PermissionTarget>();
    for (const grant of this.temporary) if (!viewerId || grant.viewerId === viewerId) {
      this.temporary.delete(grant);
      browsers.add(grant.context.browser);
    }
    const closing = [...this.peers.values()]
      .filter(peer => (!viewerId || peer.viewerId === viewerId) && (scope === 'all' || peer.kind !== 'display'))
      .map(peer => this.remove(peer));
    await Promise.allSettled([...closing, ...[...browsers].map(browser => this.syncPermissions(browser))]);
  }
  async grant(viewerId: string, permission: Permission) {
    const context = this.contextFor(viewerId);
    if (!context || context.primary || !context.controller) denied();
    const grant = { viewerId, context, permission };
    this.temporary.add(grant);
    const release = async () => {
      if (this.temporary.delete(grant)) await this.syncPermissions(context.browser);
    };
    try {
      await this.syncPermissions(context.browser);
      if (!this.temporary.has(grant)) denied();
      return release;
    } catch (error) { await release().catch(() => undefined); throw error; }
  }
  private check(id: string, viewerId: string) {
    const p = this.peers.get(id);
    const current = this.contextFor(viewerId);
    if (!p || p.viewerId !== viewerId || !current || current.connection !== p.context.connection ||
      current.browser !== p.context.browser || current.instance !== p.context.instance || current.primary !== p.context.primary ||
      (p.kind !== 'display' && p.context.primary && !current.primaryAudio) || (p.kind !== 'display' && !current.controller)) denied();
    return p;
  }
  private arm(p: Peer) {
    clearTimeout(p.timer);
    p.timer = setTimeout(() => { void this.remove(p); }, ttl);
    p.timer.unref();
  }
  private route(p: Peer) {
    return (p.context.primary ? '/primary-video/' : '/browsers/') + p.context.instance + '/peers/' + p.nativeId;
  }
  private async remove(p: Peer) {
    if (!this.peers.delete(p.id)) return;
    clearTimeout(p.timer);
    if (p.decoded) this.restoreJpeg(p.viewerId);
    await Promise.allSettled([this.syncPermissions(p.context.browser),
      ...(p.negotiated || p.state !== 'offered' ? [runtimeRequest('DELETE', this.route(p))] : [])]);
  }
  private syncPermissions(browser: PermissionTarget) {
    const run = (this.permissions.get(browser) ?? Promise.resolve()).catch(() => undefined).then(async () => {
      const permissions = new Set<Permission>();
      for (const p of this.peers.values()) {
        if (p.context.browser === browser && p.negotiated && p.kind === 'microphone') permissions.add(p.kind);
      }
      for (const grant of this.temporary) if (grant.context.browser === browser) permissions.add(grant.permission);
      await browser.setPermissions([...permissions]);
    });
    this.permissions.set(browser, run);
    return run;
  }
}
