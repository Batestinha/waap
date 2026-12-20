import assert from 'node:assert/strict';
import { once } from 'node:events';
import { PassThrough, Readable } from 'node:stream';
import { test } from 'node:test';
import type { Adb } from '../../../packages/primary-device/src/adb';
import { AndroidViewerFiles } from '../../../packages/primary-device/src/viewerFiles';

function fixture() {
  const commands: string[][] = [];
  const streams: { args: string[]; content: Buffer[]; signal: AbortSignal }[] = [];
  const agent = {
    shell: async (args: string[]) => {
      commands.push(args);
      const stdout = args[1] === 'read'
        ? '[{"id":"05e0617c-354f-4ae6-b4ef-91e8a4c418cc","name":"fixture.png"}]'
        : 'Result: Bundle[{accepted=true}]';
      return { stdout, stderr: '', code: 0 };
    },
    binaryShell: (args: string[], signal: AbortSignal) => {
      const stdin = new PassThrough();
      const stdout = new PassThrough();
      const content: Buffer[] = [];
      stdin.on('data', chunk => content.push(chunk));
      streams.push({ args, content, signal });
      if (args[1] === 'read') stdout.end(Buffer.from([0, 255, 0, 128]));
      const done = once(stdin, 'end', { signal }).then(() => undefined);
      return { stdin, stdout, done, stop: () => { stdin.end(); stdout.end(); } };
    }
  };
  return { files: new AndroidViewerFiles(agent as unknown as Adb), commands, streams };
}

test('Android viewer transfers binary bytes and publishes only the completed batch', async () => {
  const { files, commands, streams } = fixture();
  const viewer = 'viewport';
  const user = 10;
  const app = 'com.whatsapp';
  const batch = await files.begin(viewer, user, app);
  const bytes = Buffer.from([0, 255, 128, 10, 13]);
  await files.upload(viewer, user, batch.id, 'image.png', Readable.from([bytes]));
  assert.deepEqual(Buffer.concat(streams[0]!.content), bytes);
  assert.match(streams[0]!.args.join(' '), /\/to-android\/.+\/image\.png/);
  assert.equal(commands.some(args => args.includes('publish')), false);
  await files.finish(viewer, user, batch.id, false);
  assert.equal(commands.some(args => args.includes('publish')), true);
  const list = await files.list(viewer, user, app);
  const output = new PassThrough();
  const received: Buffer[] = [];
  output.on('data', chunk => received.push(chunk));
  await files.download(viewer, user, list[0]!.id, output);
  assert.deepEqual(Buffer.concat(received), Buffer.from([0, 255, 0, 128]));
  await files.close(viewer);
  assert.equal(commands.some(args => args.includes('end')), true);
  await assert.rejects(files.download(viewer, user, list[0]!.id, new PassThrough()), /control expired/);
});

test('lifting control cancels a partial Primary upload', async () => {
  const { files, streams, commands } = fixture();
  const batch = await files.begin('viewport', 10, 'com.whatsapp');
  const content = new PassThrough();
  const upload = files.upload('viewport', 10, batch.id, 'fixture.txt', content);
  const fails = assert.rejects(upload);
  content.write('partial');
  await files.close('viewport');
  await fails;
  assert.equal(streams[0]!.signal.aborted, true);
  assert.equal(commands.some(args => args.includes('publish')), false);
});

test('the link reader renews the same Android file lease while control lasts', async context => {
  let now = 180_000;
  context.mock.method(Date, 'now', () => now);
  const operations: { method: string; token: string }[] = [];
  let reads = 0;
  const adb = {
    shell: async (args: string[]) => {
      operations.push({ method: args[args.indexOf('--method') + 1]!, token: args[args.indexOf('--arg') + 1]! });
      return { stdout: 'Result: Bundle[{accepted=true}]', stderr: '', code: 0 };
    },
    binaryShell: () => ({
      stdin: new PassThrough(),
      stdout: new PassThrough(),
      done: Promise.resolve().then(async () => {
        if (++reads === 2) await files.close('viewer');
        now += 120_000;
      }),
      stop() {}
    })
  } as unknown as Adb;
  const files = new AndroidViewerFiles(adb);
  await files.listen('viewer', 10, 'com.whatsapp.w4b', () => assert.fail('Unexpected link'));
  assert.equal(reads, 2);
  assert.deepEqual(operations.map(({ method }) => method), ['open', 'open', 'end']);
  assert.equal(new Set(operations.map(({ token }) => token)).size, 1);
});
