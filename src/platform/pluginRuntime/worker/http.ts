import { createServer, request } from 'node:http';
import type { AppConfig } from '../../config/runtimeConfig';
import type { Dispatch } from './dispatch';

export const WORKER_PEER_HEADER = 'x-waap-worker-peer';

/** Keep the public socket across generations. Authorisation still runs in Fastify. Never
 * replay an admin mutation on another worker after an ambiguous response. */
export async function listenForWorkers<T extends { port?: number }>(config: AppConfig, dispatch: Dispatch<T>) {
  const server = createServer((incoming, response) => {
    if (incoming.method === 'GET' && incoming.url === '/health') {
      response.writeHead(200, { 'content-type': 'application/json' });
      response.end(JSON.stringify({ ok: true, runtime: 'hybrid' }));
      return;
    }
    void dispatch.run(worker => new Promise<void>((resolve, reject) => {
      if (!worker.port) return reject(new Error('Worker HTTP is unavailable'));
      const call = request({ host: '127.0.0.1', port: worker.port, method: incoming.method, path: incoming.url,
        // The worker sees a loopback connection even for remote callers. Never trust a caller-supplied peer.
        headers: { ...incoming.headers, [WORKER_PEER_HEADER]: incoming.socket.remoteAddress ?? '' },
        agent: false }, upstream => {
        response.writeHead(upstream.statusCode ?? 502, upstream.headers);
        upstream.on('error', () => response.destroy());
        upstream.pipe(response);
      });
      response.once('close', () => { call.destroy(); resolve(); });
      call.once('error', reject);
      if (response.destroyed) { call.destroy(); resolve(); return; }
      incoming.pipe(call);
    }), 6_000).catch(() => {
      if (!response.headersSent) response.writeHead(503);
      response.end();
    });
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.APP_PORT, config.APP_HOST, resolve);
  });
  return server;
}
