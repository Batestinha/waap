import { writeFile } from 'node:fs/promises';
import Redis from 'ioredis';
import { createNativeRequestPacer } from '../../src/platform/transport/nativeRequestPacer';

async function main() {
  const url = process.env.WABP_FLOW_CLOCK_REDIS_URL!;
  const clock = createNativeRequestPacer(url);
  const observer = new Redis(url);
  try {
    await writeFile(process.argv[2]!, 'ready');
    const expiries: number[] = [];
    for (let i = 0; i < 2; i++) {
      await clock.acquire();
      expiries.push(Number(await observer.call('PEXPIRETIME', 'wabp:native-request-clock:v1')));
    }
    process.stdout.write(JSON.stringify(expiries));
  } finally {
    clock.close();
    observer.disconnect();
  }
}
main().catch((error) => {
  console.error(error.message);
  process.exitCode = 1;
});
