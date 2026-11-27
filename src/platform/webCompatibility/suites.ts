import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import path from 'node:path';

export const webCompatibilitySuites: Record<string, string[]> = {
  'private probes': ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--no-file-parallelism', 'tests/wa/privateProbes.test.ts'],
  'WhatsApp transport adapters': ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--no-file-parallelism',
    '--exclude', 'tests/wa/privateProbes.test.ts', 'tests/wa/', 'tests/whatsappAdapter.test.ts', 'tests/whatsappClientFactory.test.ts',
    'tests/pollVoteNormalizer.test.ts', 'tests/pollVoteOrdering.test.ts', 'tests/messageLedger.test.ts',
    'tests/stickerPackConformance.test.ts', 'tests/transportFileLoader.test.ts', 'tests/transportRawErrorLog.test.ts'],
  'viewer contracts': ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--no-file-parallelism',
    'tests/whatsappWeb', 'tests/operatorConsoleWhatsAppWebSessionService.test.ts',
    'src/platform/operatorConsole/client/src/pages/whatsappWeb/WhatsAppWebOverlay.test.tsx'],
  'Baileys patches': ['--test', 'ops/dependencies/baileys-regression.test.mjs'],
  'whatsapp-web.js patches': ['--test', 'ops/dependencies/whatsapp-web-regression.test.mjs'],
  'whatsmeow native contracts': ['--test', 'ops/dependencies/whatsmeow-regression.test.mjs'],
  'compact layout': ['--import', 'tsx', 'scripts/test-whatsapp-web-compact.ts'],
  'touch': ['--import', 'tsx', 'scripts/test-whatsapp-web-touch.ts'],
  'files and clipboard': ['--import', 'tsx', 'scripts/test-whatsapp-web-files.ts'],
  'workspace': ['scripts/test-whatsapp-web-workspace.cjs'],
  'Back navigation': ['scripts/test-whatsapp-web-back.cjs'],
  'keyboard': ['--test', 'scripts/tests/whatsapp-web-keyboard.test.mjs'],
  'authenticated Chromium viewer': ['scripts/run-whatsapp-web-runtime.cjs', '--journey', '--jpeg']
};

const suiteTimeoutMs = 120_000;
export const offlineSuiteBudgetMs = Object.keys(webCompatibilitySuites).length * suiteTimeoutMs;

export async function runWebCompatibilitySuites(signal: AbortSignal): Promise<string[]> {
  const failures: string[] = [];
  for (const [name, args] of Object.entries(webCompatibilitySuites)) {
    signal.throwIfAborted();
    if (!await runWebCompatibilitySuite(args, signal)) failures.push(name);
  }
  return failures;
}

/** Each offline process owns its temporary profiles and a process group including Chromium. */
export async function runWebCompatibilitySuite(args: string[], signal: AbortSignal): Promise<boolean> {
  signal.throwIfAborted();
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-web-check-'));
  try {
    return await new Promise<boolean>((resolve, reject) => {
      const child = spawn(process.execPath, args, { detached: true, stdio: 'ignore',
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, NODE_ENV: 'test', GOMAXPROCS: '2', BOT_ENV_FILE: '/dev/null',
          WHATSAPP_ACCOUNT_ID: 'fixture', WHATSAPP_SESSION_ID: 'fixture', RUNTIME_BINDING_ID: 'fixture',
          NODE_OPTIONS: '--max-old-space-size=512', PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
          DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
          SECRET_ENCRYPTION_KEY: '0'.repeat(64) } });
      // Chromium and its children inherit the lower CPU scheduling priority.
      if (child.pid) { try { setPriority(child.pid, 10); } catch { /* The process may already have exited. */ } }
      const stop = () => {
        if (child.pid) {
          try { process.kill(-child.pid, 'SIGKILL'); } catch (error) {
            if ((error as NodeJS.ErrnoException).code !== 'ESRCH') throw error;
          }
        }
      };
      const timeout = setTimeout(stop, suiteTimeoutMs);
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      child.once('error', reject);
      child.once('close', code => {
        clearTimeout(timeout);
        signal.removeEventListener('abort', stop);
        // A failed browser launch can leave a renderer after the test process exits.
        stop();
        resolve(code === 0);
      });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}
