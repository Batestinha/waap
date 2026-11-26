import { execFileSync } from 'node:child_process';
import { test } from 'node:test';

// These binaries are compiled from the same sources as the shipped daemon.
// Its source-relative testdata is already in the runtime image.
for (const [binary, directory] of [['daemon', 'daemon'], ['vendor', 'third_party/whatsmeow']]) {
  test('installed whatsmeow ' + binary + ' contracts', () => {
    execFileSync('/usr/local/lib/wabp-compatibility/' + binary + '.test',
      ['-test.parallel=1', '-test.timeout=55s'], {
        cwd: 'src/platform/transport/whatsmeow/internal/' + directory,
        env: { PATH: process.env.PATH, HOME: process.env.HOME, TMPDIR: process.env.TMPDIR, GOMAXPROCS: '2' },
        timeout: 58_000, stdio: 'inherit'
      });
  });
}
