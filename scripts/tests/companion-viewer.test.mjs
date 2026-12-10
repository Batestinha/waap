import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { mkdtemp, mkdir, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import net from 'node:net';
import http from 'node:http';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';

const viewer = process.env.WABP_TEST_VIEWER_ENTRY || fileURLToPath(new URL('../whatsapp-web-runtime/server.mjs', import.meta.url));
const chromium = process.env.WABP_TEST_CHROMIUM;
function rpc(socketPath, method, url, body) {
  return new Promise((resolve,reject) => {
    const req=http.request({socketPath,method,path:url,signal:AbortSignal.timeout(15000)}, res => {
      let text=''; res.setEncoding('utf8'); res.on('data', v => {text+=v;}); res.on('error',reject);
      res.on('end',() => res.statusCode===200 ? resolve(JSON.parse(text)) : reject(new Error('viewer status '+res.statusCode)));
    });
    req.on('error',reject); req.end(body ? JSON.stringify(body) : undefined);
  });
}

test('central viewer delegates a real browser, enforces its shared capacity and never falls back', {skip:!chromium,timeout:60000}, async t => {
  const root=await mkdtemp(path.join(tmpdir(),'wabpv-'));
  const children=[];
  t.after(async () => {
    for (const child of children.reverse()) {
      if (child.exitCode===null && child.signalCode===null) {
        const closed=once(child,'exit'); child.kill('SIGTERM'); await closed;
      }
    }
    await rm(root,{recursive:true,force:true});
  });
  const key='43507534-ac07-4881-89d1-79ece1e47b1a';
  const binding={key,slot:3};
  const worker=path.join(root,'companions',key);
  const control=path.join(root,'control.sock');
  const profile=path.join(root,'profiles','a','operator-console-browser');
  const another=path.join(root,'profiles','b','operator-console-browser');
  await Promise.all([worker,profile,another].map(p=>mkdir(p,{recursive:true})));
  async function start(socket, extra={}) {
    const child=spawn(process.execPath,[viewer],{env:{...process.env,HOME:root,
      PUPPETEER_EXECUTABLE_PATH:chromium, WABP_WEB_PROFILE_ROOTS:path.join(root,'profiles'),
      WABP_WEB_RUNTIME_SOCKET:socket, WABP_COMPANION_ROUTING:'enforce',WEB_VIEWER_MAX_BROWSERS:'1',...extra},stdio:'ignore'});
    children.push(child);
    for(let i=0;i<100;i++){
      if(child.exitCode!==null) throw Error('viewer exited '+child.exitCode);
      try { await rpc(socket,'GET','/health'); return; } catch { await delay(50); }
    }
    throw Error('viewer did not start');
  }
  await start(control);
  const hello=await rpc(control,'GET','/hello');
  assert.ok(hello.features.includes('account-egress'));
  const launch=(p,companion) => rpc(control,'POST','/browsers',{profile:p,media:false,companion});
  await assert.rejects(launch(profile,binding),/409/);
  assert.equal((await rpc(control,'GET','/browsers')).open,0);
  await assert.rejects(launch(profile,undefined),/409/);
  await start(path.join(worker,'control.sock'), {WABP_COMPANION_WORKER_KEY:key,WABP_COMPANION_SLOT:'3',
    WABP_COMPANION_EGRESS_LISTEN:path.join(worker,'egress.sock')});
  await assert.rejects(launch(profile,{key,slot:4}),/409/);
  const info=await launch(profile,binding);
  assert.ok(info.endpoint.startsWith(worker+'/session-'));
  assert.ok((await stat(info.endpoint)).isSocket());
  await assert.rejects(launch(another,binding),/409/);
  const cdp=net.connect(info.endpoint);
  try {
    await once(cdp,'connect'); cdp.setEncoding('utf8');
    cdp.write(JSON.stringify({id:9,method:'Browser.getVersion'})+'\0');
    let text='';
    for await(const chunk of cdp){text+=chunk;if(text.includes('\0'))break;}
    assert.match(text,/Chrome\//);
  } finally {cdp.destroy();}
  for(let i=0;i<120 && (await rpc(control,'GET','/browsers')).open;i++) await delay(100);
  assert.equal((await rpc(control,'GET','/browsers')).open,0);
  if (hello.protocols.includes(2)) {
    const check=await rpc(control,'POST','/browsers',{profile,media:false,companion:binding,protocol:2,check:true});
    assert.ok(check.endpoint.startsWith(worker+'/session-') && check.endpoint.endsWith('/engine.sock'));
    await rpc(control,'DELETE','/browsers/'+check.id);
  }
});
