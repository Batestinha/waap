import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { once } from 'node:events';
import type { AppConfig } from '../../../src/platform/config/runtimeConfig';
import { listenForWorkers, WORKER_PEER_HEADER } from '../../../src/platform/pluginRuntime/worker/http';
import { describe, expect, it } from 'vitest';
import { deferred } from '../../../src/platform/pluginRuntime/worker/channel';
import { Dispatch } from '../../../src/platform/pluginRuntime/worker/dispatch';

describe('plugin generation handover', () => {
  it('lets admitted handlers finish and releases queued calls in order on the new worker', async () => {
    const router = new Dispatch<number>();
    const gate = deferred();
    router.open(1);
    const first = router.run(async version => { await gate.promise; return version; });
    const drained = router.drain(500);
    const calls: string[] = [];
    const queued = ['a', 'b', 'c'].map(name => router.run(async version => { calls.push(name + version); }));
    gate.resolve();
    await drained;
    expect(await first).toBe(1);
    expect(calls).toEqual([]);
    router.open(2);
    await Promise.all(queued);
    expect(calls).toEqual(['a2', 'b2', 'c2']);
  });

  it('keeps the public port and forwards each authenticated mutation to one worker', async () => {
    const router = new Dispatch<{ port: number }>();
    const config = { APP_HOST: '127.0.0.1', APP_PORT: 0 } as AppConfig;
    const host = await listenForWorkers(config, router);
    const port = (server: Server) => (server.address() as AddressInfo).port;
    const url = 'http://127.0.0.1:' + port(host);
    const calls: string[] = [];
    const peers = ['first', 'second'].map(id => createServer(async (req, res) => {
      let body = '';
      for await (const chunk of req) body += chunk;
      calls.push([id, req.method, req.url, req.headers.authorization, req.headers[WORKER_PEER_HEADER], body].join(' '));
      res.end(id);
    }));
    try {
      await Promise.all(peers.map(peer => once(peer.listen(0, '127.0.0.1'), 'listening')));
      const mutate = async () => (await fetch(url + '/action', {
        method: 'POST', headers: { authorization: 'Bearer test', [WORKER_PEER_HEADER]: 'untrusted' }, body: 'payload'
      })).text();
      router.open({ port: port(peers[0]!) });
      expect(await mutate()).toBe('first');
      await router.drain(500);
      const waiting = mutate();
      expect((await fetch(url + '/health')).ok).toBe(true);
      expect(calls).toHaveLength(1);
      router.open({ port: port(peers[1]!) });
      expect(await waiting).toBe('second');
      expect(calls).toEqual(['first POST /action Bearer test 127.0.0.1 payload', 'second POST /action Bearer test 127.0.0.1 payload']);
    } finally {
      router.stop();
      for (const server of [host, ...peers]) { server.close(); server.closeAllConnections(); }
    }
  });

  it('never dispatches a queued message after its caller timed out', async () => {
    const router = new Dispatch<number>();
    let called = false;
    await expect(router.run(async () => { called = true; }, 10)).rejects.toThrow('unavailable');
    router.open(2);
    await router.run(async () => {});
    expect(called).toBe(false);
  });

  it('allows rollback on drain timeout without replaying in-flight work', async () => {
    const router = new Dispatch<number>();
    const gate = deferred();
    router.open(1);
    const original = router.run(async () => gate.promise);
    const drain = router.drain(10);
    const queued = router.run(async version => version);
    await expect(drain).rejects.toThrow('timed out');
    router.open(1);
    expect(await queued).toEqual(1);
    gate.resolve();
    await original;
    await router.drain(10);
    const held = router.run(async version => version);
    router.stop();
    await expect(held).rejects.toThrow('unavailable');
    expect(() => router.open(2)).toThrow('stopped');
  });
});
