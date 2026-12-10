import http from 'node:http';
import net from 'node:net';
import path from 'node:path';
import { once } from 'node:events';
import { chmod, lstat, unlink } from 'node:fs/promises';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
const provider = /(^|\.)(whatsapp\.com|whatsapp\.net|fbcdn\.net|fbsbx\.com)$/i;

export function workerSocket(folder, binding) {
  if (!binding || !uuid.test(binding.key) || !Number.isInteger(binding.slot) || binding.slot < 1 || binding.slot > 65535) {
    throw new Error('Invalid viewer route');
  }
  return path.join(folder, 'companions', binding.key, 'control.sock');
}

// Retain this HTTP response as the browser's lease. A crash or restart at either
// end releases the shared camera/profile reservation and ends the remote browser.
export function openWorkerBrowser(socketPath, input, onEnd) {
  return new Promise((resolve, reject) => {
    let ended = false;
    const finish = error => {
      if (ended) return;
      ended = true;
      clearTimeout(timer);
      reject(error ?? new Error('Account viewer closed before launch'));
      onEnd();
    };
    const req = http.request({ socketPath, path: '/worker/browsers', method: 'POST' }, res => {
      if (res.statusCode !== 200) { res.resume(); finish(new Error('Account viewer unavailable')); return; }
      let header = '';
      res.setEncoding('utf8');
      res.on('error', finish);
      res.on('close', () => finish());
      res.on('data', chunk => {
        if (header === null) return;
        header += chunk;
        if (header.length > 8192) { req.destroy(new Error('Invalid worker launch response')); return; }
        if (!header.endsWith('\n')) return;
        try {
          const info = JSON.parse(header);
          const endpoint = input.protocol === 2 ? 'engine.sock' : 'cdp.sock';
          if (!uuid.test(info.id) || typeof info.files !== 'string' || path.dirname(info.files) !== path.dirname(socketPath) ||
              !/^session-[a-zA-Z0-9]{6}$/.test(path.basename(info.files)) || info.endpoint !== path.join(info.files, endpoint) ||
              info.protocol !== (input.protocol ?? 1) || typeof info.media !== 'boolean' || (info.media && !input.media)) {
            throw new Error('Invalid worker browser endpoint');
          }
          header = null;
          clearTimeout(timer);
          resolve({ info, close: () => req.destroy() });
        } catch (error) { req.destroy(error); }
      });
    });
    const timer = setTimeout(() => req.destroy(new Error('Account viewer launch timed out')), 20000);
    req.on('error', finish);
    req.end(JSON.stringify(input));
  });
}

export function relayWorkerRequest(socketPath, req, res) {
  const upstream = http.request({ socketPath, path: req.url, method: req.method,
    headers: { 'content-type': 'application/json' } }, reply => {
    res.writeHead(reply.statusCode, { 'content-type': reply.headers['content-type'] ?? 'application/json', 'cache-control': 'no-store' });
    reply.on('error', () => res.destroy());
    reply.pipe(res);
  });
  upstream.on('error', () => {
    if (!res.headersSent) res.writeHead(503);
    res.end();
  });
  res.once('close', () => upstream.destroy());
  req.pipe(upstream);
}

// The account namespace provides the route and resolver. Only HTTPS tunnels
// for provider traffic are accepted on this private Unix socket.
export async function serveCompanionEgress(socketPath, connect = net.connect) {
  try {
    const stat = await lstat(socketPath);
    if (!stat.isSocket()) throw new Error('Unexpected companion socket file');
    const active = await new Promise((resolve, reject) => {
      const probe = net.connect(socketPath);
      probe.once('connect', () => { probe.end(); resolve(true); });
      probe.once('error', error => error.code === 'ECONNREFUSED' ? resolve(false) : reject(error));
    });
    if (active) throw new Error('Account egress is already running');
    await unlink(socketPath);
  } catch (error) { if (error.code !== 'ENOENT') throw error; }
  const server = http.createServer((_req, res) => { res.writeHead(405); res.end(); });
  server.on('connect', (req, downstream, head) => {
    const match = /^([a-z0-9.-]{1,253}):443$/i.exec(req.url);
    if (!match || !provider.test(match[1])) { downstream.end('HTTP/1.1 403 Forbidden\r\n\r\n'); return; }
    const upstream = connect({ host: match[1], port: 443, family: 4 });
    const timeout = setTimeout(() => upstream.destroy(new Error('Connect timed out')), 15000);
    downstream.on('error', () => upstream.destroy());
    downstream.on('close', () => upstream.destroy());
    upstream.on('error', () => downstream.destroy());
    upstream.on('close', () => { clearTimeout(timeout); downstream.destroy(); });
    upstream.once('connect', () => {
      clearTimeout(timeout);
      downstream.write('HTTP/1.1 200 Connection Established\r\n\r\n');
      if (head.length) upstream.write(head);
      downstream.pipe(upstream).pipe(downstream);
    });
  });
  server.listen(socketPath);
  await once(server, 'listening');
  await chmod(socketPath, 0o666); // Parent directory is traversable only with its account capability.
  return server;
}
