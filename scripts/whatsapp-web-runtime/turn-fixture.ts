import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { Page } from 'puppeteer';

export async function configureTurnFixture(root: string): Promise<() => void> {
  const config = process.env.WABP_WEB_QA_TURN_CONFIG;
  if (!config) throw new Error('Set WABP_WEB_QA_TURN_CONFIG to a private file containing the TURN key ID and token.');
  const [id, secret, ...extra] = (await readFile(config, 'utf8')).trim().split(/\r?\n/).map(line => line.trim());
  if (!id || !/^[a-zA-Z0-9_-]{1,128}$/.test(id) || !secret || /\s/.test(secret) || extra.length) {
    throw new Error('The QA TURN file must contain the key ID and token on separate lines.');
  }
  const file = path.join(root, 'turn-token');
  await writeFile(file, secret, { mode: 0o600, flag: 'wx' });
  process.env.WABP_WEB_TURN_KEY_ID = id;
  process.env.WABP_WEB_TURN_TOKEN_FILE = file;
  const fetchOriginal = globalThis.fetch;
  globalThis.fetch = async (input, init) => {
    const response = await fetchOriginal(input, init);
    if (typeof input !== 'string' || !input.startsWith('https://rtc.live.cloudflare.com/v1/turn/keys/') || !response.ok) return response;
    const { iceServers } = await response.json() as { iceServers: RTCIceServer[] };
    const tlsServers = iceServers.map(server => ({
      ...server,
      urls: [server.urls].flat().filter(url => url.startsWith('turns:'))
    })).filter(server => server.urls.length);
    if (tlsServers.length === 0) throw new Error('The TURN provider returned no TLS relay.');
    return Response.json({ iceServers: tlsServers });
  };
  return () => {
    delete process.env.WABP_WEB_TURN_KEY_ID;
    delete process.env.WABP_WEB_TURN_TOKEN_FILE;
    globalThis.fetch = fetchOriginal;
  };
}

declare global {
  interface Window { wabpFixturePeers: RTCPeerConnection[] }
}

export async function observeMediaPeers(page: Page, forceRelay: boolean) {
  await page.evaluateOnNewDocument(relay => {
    window.wabpFixturePeers = [];
    const NativeConnection = window.RTCPeerConnection;
    window.RTCPeerConnection = class extends NativeConnection {
      constructor(configuration?: RTCConfiguration) {
        super(configuration);
        window.wabpFixturePeers.push(this);
      }
    };
    if (!relay) return;
    const nativeFetch = window.fetch.bind(window);
    window.fetch = async (input, init) => {
      if (typeof input !== 'string' || !input.endsWith('/whatsapp-web/media/sessions') || init?.method !== 'POST' || typeof init.body !== 'string') {
        return nativeFetch(input, init);
      }
      const request = JSON.parse(init.body);
      const response = await nativeFetch(input, { ...init, body: JSON.stringify({ ...request, relayOnly: true }) });
      if (!response.ok) return response;
      const answer = await response.json();
      return Response.json({ ...answer, renewIceAfterMs: request.kind === 'sound' && window.wabpFixturePeers.length === 0 ? 22000 : answer.renewIceAfterMs });
    };
  }, forceRelay);
}

export async function verifyRelayRenewal(page: Page) {
  await page.waitForFunction(async () => {
    const peers = window.wabpFixturePeers;
    if (peers.length < 2 || peers[0]?.connectionState !== 'closed') return false;
    const current = peers.at(-1);
    if (!current || current.connectionState !== 'connected' || current.getConfiguration().iceTransportPolicy !== 'relay') return false;
    const servers = current.getConfiguration().iceServers;
    if (!servers?.length || servers.some(server => [server.urls].flat().some(url => !url.startsWith('turns:')))) return false;
    const stats = await current.getStats();
    for (const report of stats.values()) {
      if (report.type !== 'transport' || !report.selectedCandidatePairId) continue;
      const pair = stats.get(report.selectedCandidatePairId);
      const local = stats.get(pair?.localCandidateId);
      const remote = stats.get(pair?.remoteCandidateId);
      if (local?.candidateType === 'relay' && local.relayProtocol === 'tls' && remote?.candidateType === 'relay') return true;
    }
    return false;
  }, { timeout: 65000, polling: 250 });
}
