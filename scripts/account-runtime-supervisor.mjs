import { spawn } from 'node:child_process';

// The host admits the container. This supervisor only replaces its bot child
// after the daemon has durably authorized a watchdog restart (exit code 75).
const WATCHDOG_RESTART_EXIT_CODE = 75;
const runtime = 'dist/src/runtime/accountRuntime/main.js';
let child;
let stopping = false;

for (const signal of ['SIGINT', 'SIGTERM']) {
  process.on(signal, () => {
    stopping = true;
    child?.kill(signal);
  });
}

while (!stopping) {
  child = spawn(process.execPath, ['--expose-gc', runtime], {
    stdio: 'inherit',
    env: process.env,
    // Its own process group. dumb-init signals the whole group of its child (this supervisor), and the
    // runtime's helpers (Prisma's query engine, the whatsmeow daemon) share the runtime's group: a group
    // signal killed them before the runtime could drain. This supervisor forwards each stop signal itself.
    detached: true
  });
  const outcome = await new Promise((resolve) => {
    child.once('error', (error) => resolve({ error }));
    child.once('exit', (code, signal) => resolve({ code, signal }));
  });
  child = undefined;
  if (stopping) break;
  if (outcome.code === WATCHDOG_RESTART_EXIT_CODE) {
    await new Promise((resolve) => setTimeout(resolve, 1000));
    continue;
  }
  if (outcome.error) console.error('Account runtime failed to start:', outcome.error);
  process.exitCode = outcome.code ?? 1;
  break;
}
