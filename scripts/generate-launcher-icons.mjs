import { readFile } from 'node:fs/promises';
import { createRequire } from 'node:module';

const require = createRequire(import.meta.url);
const sharp = require('sharp');
const icons = new URL('../src/platform/operatorConsole/client/public/icons/', import.meta.url);
const svg = await readFile(new URL('wabp-robot-v3.svg', icons), 'utf8');

for (const size of [180, 192, 512]) {
  await sharp(Buffer.from(svg)).resize(size, size)
    .png().toFile(new URL(`wabp-robot-v3-${size}.png`, icons).pathname);
}

// Match the suite's maskable padding and keep the entire mark inside the safe circle.
const maskable = svg.replace('rx="112"', 'rx="0"')
  .replace('translate(120 120) scale(8.5)', 'translate(144 144) scale(7)');
await sharp(Buffer.from(maskable)).png()
  .toFile(new URL('wabp-robot-v3-maskable-512.png', icons).pathname);
