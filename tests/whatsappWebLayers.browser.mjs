// Run with node tests/whatsappWebLayers.browser.mjs and a local Puppeteer browser.
// A healthy decoder can still be hidden behind the last JPEG in the floating viewer.
import assert from 'node:assert/strict';
import { fileURLToPath } from 'node:url';
import puppeteer from 'puppeteer';

const browser = await puppeteer.launch();
try {
  const page = await browser.newPage();
  await page.setContent('<div class="whatsapp-web-frame-shell" style="width:300px;height:300px;border:0;background:#000"></div>');
  await page.addStyleTag({ path: fileURLToPath(new URL('../src/platform/operatorConsole/client/src/styles.css', import.meta.url)) });
  const shell = await page.$('.whatsapp-web-frame-shell');
  const pixels = async () => {
    const png = await shell.screenshot({ encoding: 'base64' });
    return page.evaluate(async data => {
      const image = new Image();
      image.src = 'data:image/png;base64,' + data;
      await image.decode();
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 300;
      const ctx = canvas.getContext('2d');
      ctx.drawImage(image, 0, 0);
      return [15, 150, 285].map(x => Array.from(ctx.getImageData(x, 150, 1, 1).data).slice(0, 3));
    }, png);
  };

  for (const videoFirst of [true, false]) {
    await shell.evaluate(async (box, first) => {
      const canvas = document.createElement('canvas');
      canvas.width = canvas.height = 300;
      const ctx = canvas.getContext('2d');
      ctx.fillStyle = 'red';
      ctx.fillRect(0, 0, 300, 300);
      const img = new Image();
      img.src = canvas.toDataURL('image/jpeg');
      img.className = 'whatsapp-web-frame';
      await img.decode();
      canvas.width = 150;
      const video = document.createElement('video');
      video.className = 'whatsapp-web-media-video';
      video.muted = true;
      video.srcObject = canvas.captureStream();
      box.replaceChildren(...(first ? [video, img] : [img, video]));
      ctx.fillStyle = 'lime';
      ctx.fillRect(0, 0, 150, 300);
      await video.play();
    }, videoFirst);
    const preview = await pixels();
    assert(preview.every(([r, g]) => r > 230 && g < 20));
    await shell.$eval('video', video => video.classList.add('decoded'));
    const [left, center, right] = await pixels();
    assert(center[1] > 230 && center[0] < 20, 'JPEG covered the decoded stream');
    assert([...left, ...right].every(channel => channel < 20), 'JPEG leaked into the letterbox');
    await shell.$eval('video', video => {
      video.classList.remove('decoded');
      video.srcObject.getTracks().forEach(track => track.stop());
    });
    assert.deepEqual(await pixels(), preview, 'JPEG did not return after video stopped');
  }
} finally {
  await browser.close();
}
