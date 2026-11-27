import net from 'node:net';
import tls from 'node:tls';
import { once } from 'node:events';

// Debian's libnice does not negotiate standard TLS for TURN. Give it a private
// TCP listener and negotiate certificate-verified TLS at the container edge.
async function openTunnel(host, port, signal) {
  const connections = new Set();
  const listener = net.createServer({ pauseOnConnect: true }, local => {
    if (signal.aborted || connections.size >= 6) { local.destroy(); return; }
    const relay = tls.connect({ host, port, servername: host, minVersion: 'TLSv1.2' });
    const close = () => { local.destroy(); relay.destroy(); };
    const deadline = setTimeout(close, 6000);
    connections.add(close);
    local.once('error', close);
    relay.once('error', close);
    local.once('close', close);
    relay.once('close', () => { clearTimeout(deadline); connections.delete(close); close(); });
    relay.once('secureConnect', () => {
      clearTimeout(deadline);
      local.pipe(relay).pipe(local);
      local.resume();
    });
  });
  signal.addEventListener('abort', () => {
    for (const close of connections) close();
  }, { once: true });
  const ready = once(listener, 'listening', { signal });
  listener.listen({ host: '127.0.0.1', port: 0, signal });
  await ready;
  return listener.address().port;
}

export async function nativeTurnServers(servers, signal) {
  const tunnels = new Map();
  const result = [];
  for (const server of servers) {
    const urls = [];
    for (const url of [server.urls].flat()) {
      if (!url.startsWith('turns:')) { urls.push(url); continue; }
      const match = /^turns:(turn\.cloudflare\.com)(?::(443|5349))?(?:\?transport=tcp)?$/.exec(url);
      if (!match) throw new Error('Unsupported TURN TLS endpoint');
      const [, host, port = '5349'] = match;
      if (!tunnels.has(port)) tunnels.set(port, await openTunnel(host, Number(port), signal));
      urls.push('turn:127.0.0.1:' + tunnels.get(port) + '?transport=tcp');
    }
    result.push({ ...server, urls });
  }
  return result;
}
