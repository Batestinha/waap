import test from 'node:test';
import assert from 'node:assert/strict';
import net from 'node:net';
import http from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { openWorkerBrowser, serveCompanionEgress, workerSocket } from '../whatsapp-web-runtime/companion.mjs';

const key = 'f5860360-4014-4011-8b12-e5038c06a989';
async function temp(t) {
  const dir = await mkdtemp(path.join(tmpdir(), 'wabp-route-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

test('each socket connects only its own HTTPS destinations', async t => {
  const root = await temp(t);
  const seen = [];
  const echo = net.createServer(s => s.pipe(s));
  echo.listen(0, '127.0.0.1');
  await once(echo, 'listening');
  t.after(() => echo.close());
  for (const id of ['a','b']) {
    const file = path.join(root, id);
    const worker = await serveCompanionEgress(file, opts => {
      seen.push([id, opts.host, opts.port, opts.family]);
      return net.connect(echo.address().port, '127.0.0.1');
    });
    t.after(() => worker.close());
    for (const [dest, allowed] of [['cdn.whatsapp.net:443', true], ['badwhatsapp.net:443', false], ['127.0.0.1:443', false], ['web.whatsapp.com:80', false]]) {
      const sock = net.connect(file);
      try {
        sock.write('CONNECT '+dest+' HTTP/1.1\r\nHost: '+dest+'\r\n\r\n');
        assert.match((await once(sock, 'data'))[0].toString(), allowed ? /200 Connection/ : /403 Forbidden/);
        if (allowed) { sock.write('fixture'); assert.equal((await once(sock, 'data'))[0].toString(), 'fixture'); }
      } finally { sock.destroy(); }
    }
  }
  assert.deepEqual(seen, [['a','cdn.whatsapp.net',443,4], ['b','cdn.whatsapp.net',443,4]]);
});

test('scoped workspace lease lasts until the worker has released its browser', async t => {
  const dir = await temp(t);
  const file = path.join(dir,'control.sock');
  let lease;
  const server = http.createServer((req,res) => {
    assert.equal(req.url, '/worker/browsers');
    req.resume();
    const files=path.join(dir,'session-123abc');
    res.writeHead(200); res.write(JSON.stringify({id:key,files,endpoint:path.join(files,'cdp.sock'),protocol:1,media:false})+'\n');
    lease = res;
  });
  server.listen(file);
  await once(server,'listening');
  t.after(() => server.close());
  let ended = false;
  const closed = Promise.withResolvers();
  const result = await openWorkerBrowser(file, {companion:{key,slot:1}}, () => { ended = true; closed.resolve(); });
  assert.equal(result.info.id, key);
  assert.equal(ended, false);
  lease.end(); await closed.promise;
  assert.equal(ended,true);
  assert.throws(() => workerSocket(dir,{key:'../other',slot:1}));
  assert.throws(() => workerSocket(dir,{key,slot:0}));
  assert.equal(workerSocket(dir,{key,slot:2}),path.join(dir,'companions',key,'control.sock'));
  await assert.rejects(openWorkerBrowser(path.join(dir,'absent'),{companion:{key,slot:2}},()=>{}));
});
