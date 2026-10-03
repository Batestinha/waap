#!/usr/bin/env node

import { spawnSync } from 'node:child_process';

const pairs = process.argv.slice(2);
if (pairs.length === 0 || pairs.length % 2 !== 0) {
  throw new Error('usage: image-inventory.mjs <service> <image-ref> [...]');
}

const images = [];
for (let index = 0; index < pairs.length; index += 2) {
  const service = pairs[index];
  const imageRef = pairs[index + 1];
  const result = spawnSync('docker', ['image', 'inspect', imageRef], {
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe']
  });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error(`Unable to inspect rehearsal image ${imageRef}.`);
  const [inspection] = JSON.parse(result.stdout);
  images.push({
    service,
    requestedRef: imageRef,
    imageId: inspection.Id,
    repoDigests: inspection.RepoDigests ?? [],
    architecture: inspection.Architecture,
    os: inspection.Os,
    created: inspection.Created
  });
}

process.stdout.write(`${JSON.stringify({ schemaVersion: 1, images }, null, 2)}\n`);
