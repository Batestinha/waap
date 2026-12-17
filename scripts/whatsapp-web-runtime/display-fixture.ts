import assert from 'node:assert/strict';
import { setTimeout as delay } from 'node:timers/promises';
import type { Page } from 'puppeteer';

type Surface = 'jpeg' | 'webRtc';
const selector: Record<Surface, string> = {
  jpeg: 'img.whatsapp-web-frame',
  webRtc: 'video.whatsapp-web-media-video.decoded'
};

export async function compareViewerDisplay(operator: Page, remote: Page) {
  await remote.evaluate(() => {
    const scene = document.createElement('section');
    scene.id = 'fixture-display';
    scene.style.cssText = 'position:fixed;inset:0;background:#fff;z-index:999;';
    const text = document.createElement('span');
    text.style.cssText = 'position:absolute;left:5%;top:5%;width:60%;font:16px monospace;color:#000';
    text.textContent = 'WhatsApp Web viewer text sample 0123456789';
    const motion = document.createElement('div');
    motion.id = 'fixture-motion';
    motion.style.cssText = 'position:absolute;top:35%;width:22%;height:24%;background:repeating-linear-gradient(15deg,#b00,#b00 3px,#00c 3px,#00c 6px);';
    const marker = document.createElement('button');
    marker.style.cssText = 'position:absolute;left:48%;top:76%;width:4%;height:8%;border:0;background:#0f0';
    marker.addEventListener('pointerdown', () => {
      const red = marker.dataset.red !== 'true';
      marker.dataset.red = String(red);
      marker.style.background = red ? '#f00' : '#0f0';
    });
    scene.append(text, motion, marker);
    document.body.append(scene);
  });
  const network = await operator.createCDPSession();
  await network.send('Network.enable');
  let jpegBytes = 0;
  network.on('Network.eventSourceMessageReceived', message => {
    if (message.eventName !== 'frame') return;
    jpegBytes += Buffer.byteLength(message.data);
  });
  await operator.$eval('img.whatsapp-web-frame', image => {
    image.dataset.fixtureDecoded = '0';
    image.addEventListener('load', () => {
      image.dataset.fixtureDecoded = String(Number(image.dataset.fixtureDecoded) + 1);
    });
  });
  const capture = async (surface: Surface) => {
    await operator.waitForSelector(selector[surface], { visible: true });
    const initial = await readFrameCounters(operator, surface, jpegBytes);
    const start = performance.now();
    await remote.$eval('#fixture-motion', element => {
      element.animate([{ transform: 'translateX(0)' }, { transform: 'translateX(320px)' }], {
        duration: 850, iterations: Infinity, direction: 'alternate'
      });
    });
    await delay(5000);
    const end = await readFrameCounters(operator, surface, jpegBytes);
    const seconds = (performance.now() - start) / 1000;
    await remote.$eval('#fixture-motion', element => element.getAnimations().forEach(animation => animation.cancel()));

    const latencies: number[] = [];
    for (let i = 0; i < 8; i++) {
      const started = performance.now();
      const point = await operator.$eval(selector[surface], element => {
        const rect = element.getBoundingClientRect();
        const frame = element instanceof HTMLImageElement
          ? [element.naturalWidth, element.naturalHeight] : [(element as HTMLVideoElement).videoWidth, (element as HTMLVideoElement).videoHeight];
        const scale = Math.min(rect.width / frame[0]!, rect.height / frame[1]!);
        const height = frame[1]! * scale;
        return { x: rect.left + rect.width / 2, y: rect.top + (rect.height - height) / 2 + height * .8 };
      });
      await operator.mouse.click(point.x, point.y);
      await operator.waitForFunction((target, red) => {
        const element = document.querySelector<HTMLImageElement | HTMLVideoElement>(target);
        if (!element) return false;
        const width = element instanceof HTMLImageElement ? element.naturalWidth : element.videoWidth;
        const height = element instanceof HTMLImageElement ? element.naturalHeight : element.videoHeight;
        const canvas = document.createElement('canvas'); canvas.width = canvas.height = 1;
        const ctx = canvas.getContext('2d')!;
        if (!width || !height) return false;
        ctx.drawImage(element, width * .5, height * .8, 1, 1, 0, 0, 1, 1);
        const [r, g] = ctx.getImageData(0, 0, 1, 1).data;
        return red ? r! > 170 && g! < 90 : g! > 170 && r! < 90;
      }, { timeout: 3000 }, selector[surface], i % 2 === 0);
      latencies.push(performance.now() - started);
    }
    const textPixels = await readViewerText(operator, selector[surface]);
    return {
      bytesPerSecond: Math.round((end.bytes - initial.bytes) / seconds),
      framesPerSecond: Math.round((end.frames - initial.frames) / seconds * 10) / 10,
      p95Ms: Math.round(latencies.sort((a, b) => a - b)[Math.ceil(latencies.length * .95) - 1]!),
      textPixels
    };
  };
  try {
    await operator.waitForSelector('video.whatsapp-web-media-video.decoded');
    await operator.locator('[aria-label="Viewer media"]').click();
    await operator.locator('[aria-label="Stop WebRTC video"]').click();
    const { textPixels: jpegText, ...jpeg } = await capture('jpeg');
    await operator.locator('[aria-label="Viewer media"]').click();
    await operator.locator('[aria-label="Start WebRTC video"]').click();
    const { textPixels: webRtcText, ...webRtc } = await capture('webRtc');
    const averageTextDelta = Math.round(jpegText.reduce((sum, pixel, i) => sum + Math.abs(pixel - webRtcText[i]!), 0) / jpegText.length);
    console.log(JSON.stringify({ displayBenchmark: { jpeg, webRtc, averageTextDelta } }));
    assert.ok(webRtc.bytesPerSecond > 0 && webRtc.bytesPerSecond < jpeg.bytesPerSecond, 'WebRTC uses less bandwidth during the motion fixture');
    assert.ok(webRtc.framesPerSecond > 0 && jpeg.framesPerSecond > 0, 'Both paths deliver decoded frames during the motion fixture');
    assert.ok(webRtc.p95Ms <= jpeg.p95Ms + 100, 'WebRTC p95 remains within 100 ms of JPEG');
    assert.ok(Math.min(...jpegText) < 100 && Math.min(...webRtcText) < 100 && averageTextDelta <= 22, 'Both paths preserve visible text and similar luminance');
    const stop = await operator.$('[aria-label="Stop WebRTC video"]');
    if (!await stop?.isVisible()) await operator.locator('[aria-label="Viewer media"]').click();
    await operator.locator('[aria-label="Stop WebRTC video"]').click();
  } finally {
    await network.detach().catch(() => undefined);
    await remote.$eval('#fixture-display', node => node.remove()).catch(() => undefined);
  }
}

async function readFrameCounters(page: Page, surface: Surface, bytes: number) {
  if (surface === 'jpeg') {
    return { bytes, frames: await page.$eval('img.whatsapp-web-frame', node => Number(node.dataset.fixtureDecoded)) };
  }
  return page.evaluate(async () => {
    const peer = window.wabpFixturePeers.at(-1);
    const stats = await peer?.getStats();
    for (const report of stats?.values() ?? []) {
      if (report.type === 'inbound-rtp' && report.kind === 'video') {
        return { bytes: report.bytesReceived + (report.headerBytesReceived ?? 0), frames: report.framesDecoded };
      }
    }
    throw new Error('No decoded WebRTC video counters.');
  });
}

function readViewerText(page: Page, target: string) {
  return page.$eval(target, node => {
    const media = node as HTMLImageElement | HTMLVideoElement;
    const width = media instanceof HTMLImageElement ? media.naturalWidth : media.videoWidth;
    const height = media instanceof HTMLImageElement ? media.naturalHeight : media.videoHeight;
    const canvas = document.createElement('canvas');
    canvas.width = 320; canvas.height = 14;
    const ctx = canvas.getContext('2d')!;
    ctx.drawImage(media, width * .05, height * .05, width * .6, 21, 0, 0, 320, 14);
    return [...ctx.getImageData(0, 0, 320, 14).data].filter((_, i) => i % 4 === 0);
  });
}
