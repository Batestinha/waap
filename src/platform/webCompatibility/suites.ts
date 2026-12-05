import { spawn } from 'node:child_process';
import { mkdtemp, rm } from 'node:fs/promises';
import { setPriority, tmpdir } from 'node:os';
import path from 'node:path';

export const webCompatibilitySuites: Record<string, string[]> = {
  'edition release evidence': ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--no-file-parallelism', 'tests/editionReleaseContext.test.ts'],
  'native Cloud Flow contract': ['node_modules/vitest/vitest.mjs', 'run', '--maxWorkers=1', '--no-file-parallelism', 'tests/nativeCapabilityIntegration.test.ts', 'tests/nativeOperationReceipts.test.ts'],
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
// Each suite may run twice (one retry), so the budget covers both attempts.
export const offlineSuiteBudgetMs = Object.keys(webCompatibilitySuites).length * suiteTimeoutMs * 2;
/** Characters of a failed suite's output kept for its incident. */
const OUTPUT_TAIL_CHARS = 600;

export interface WebCompatibilitySuiteFailure {
  name: string;
  /** The last lines a failing attempt printed (bounded); empty when it printed nothing. */
  output: string;
}

/**
 * A suite fails only when it fails twice in a row: a single miss right after a console restart is usually a busy
 * host (bots recycling, browser checks), not a regression. The failure keeps the second attempt's output tail.
 */
export async function runWebCompatibilitySuites(
  signal: AbortSignal,
  run: (args: string[], signal: AbortSignal) => Promise<SuiteRun> = runWebCompatibilitySuite
): Promise<WebCompatibilitySuiteFailure[]> {
  const failures: WebCompatibilitySuiteFailure[] = [];
  for (const [name, args] of Object.entries(webCompatibilitySuites)) {
    signal.throwIfAborted();
    if ((await run(args, signal)).ok) continue;
    signal.throwIfAborted();
    const retry = await run(args, signal);
    if (!retry.ok) failures.push({ name, output: retry.output });
  }
  return failures;
}

export interface SuiteRun {
  ok: boolean;
  output: string;
}

/** Each offline process owns its temporary profiles and a process group including Chromium. */
export async function runWebCompatibilitySuite(args: string[], signal: AbortSignal): Promise<SuiteRun> {
  signal.throwIfAborted();
  const root = await mkdtemp(path.join(tmpdir(), 'wabp-web-check-'));
  try {
    return await new Promise<SuiteRun>((resolve, reject) => {
      const child = spawn(process.execPath, args, { detached: true, stdio: ['ignore', 'pipe', 'pipe'],
        env: { PATH: process.env.PATH, HOME: root, TMPDIR: root, NODE_ENV: 'test', WABP_STATISTICS_FIXTURE: 'true', GOMAXPROCS: '2', BOT_ENV_FILE: '/dev/null',
          WHATSAPP_ACCOUNT_ID: 'fixture', WHATSAPP_SESSION_ID: 'fixture', RUNTIME_BINDING_ID: 'fixture',
          NODE_OPTIONS: '--max-old-space-size=512', PUPPETEER_EXECUTABLE_PATH: process.env.PUPPETEER_EXECUTABLE_PATH || '/usr/bin/chromium',
          DATABASE_URL: 'postgresql://fixture:fixture@127.0.0.1:1/fixture', REDIS_URL: 'redis://127.0.0.1:1',
          SECRET_ENCRYPTION_KEY: '0'.repeat(64) } });
      let output = '';
      const keep = (chunk: Buffer) => {
        output = (output + chunk.toString('utf8')).slice(-4 * OUTPUT_TAIL_CHARS);
      };
      child.stdout?.on('data', keep);
      child.stderr?.on('data', keep);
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
        resolve({ ok: code === 0, output: outputTail(output) });
      });
    });
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

/** The last non-empty lines of a suite's output, at most OUTPUT_TAIL_CHARS, without terminal colours. */
export function outputTail(output: string): string {
  const lines = output.replace(/\u001b\[[0-9;]*m/g, '').split(/\r?\n/).map((line) => line.trimEnd()).filter(Boolean);
  let tail = '';
  for (let index = lines.length - 1; index >= 0; index -= 1) {
    const next = tail ? `${lines[index]}\n${tail}` : lines[index]!;
    if (next.length > OUTPUT_TAIL_CHARS) break;
    tail = next;
  }
  return tail || (lines.at(-1) ?? '').slice(-OUTPUT_TAIL_CHARS);
}
