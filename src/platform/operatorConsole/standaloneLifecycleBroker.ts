import { spawn } from 'node:child_process';
import { chmodSync, existsSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import net from 'node:net';
import path from 'node:path';
import { z } from 'zod';
import { readEnvMapFromText } from './envFile';
import { STANDALONE_LIFECYCLE_SOCKET } from './lifecycleBrokerClient';
import { composeProjectName } from './processUtils';

/**
 * Lifecycle broker for the standalone Compose deployment.
 *
 * It is the only container that holds the Docker socket. The operator console
 * asks it, over a Unix socket on a shared tmpfs volume, to start, stop or
 * restart one account bot. It never takes a command, an image, a Compose file
 * or a path from the request: it finds the bot's env file in the shared
 * runtime-config volume, drops every variable that could redirect Compose
 * (images, volume names, networks, host files, Compose/Docker controls), adds
 * this installation's own infrastructure settings, and runs a fixed
 * `docker compose ... bot` command for that one project.
 *
 * The protocol is the host broker's (topomare.wabp.lifecycle.v1), so the
 * console's broker client works unchanged.
 */

const REQUEST_SCHEMA = z.object({
  schemaVersion: z.literal('topomare.wabp.lifecycle.v1'),
  action: z.enum(['start', 'stop', 'restart', 'status']),
  runtimeBindingId: z.string().regex(/^[a-z0-9][a-z0-9_.-]{0,127}$/u),
  requestId: z.string().uuid(),
  expectedReleaseDigest: z.string().max(80)
}).strict();

type BrokerRequest = z.infer<typeof REQUEST_SCHEMA>;

const MAX_REQUEST_BYTES = 4096;
const MAX_OUTPUT_BYTES = 16 * 1024;
const COMMAND_TIMEOUT_MS = 10 * 60 * 1000;
const ENV_FILE_MAX_BYTES = 256 * 1024;

/** Variables an account env file may not set: they would change what Compose runs or mounts. */
const DENIED_ENV = /^(COMPOSE_|DOCKER_|BUILDKIT_|WAAP_)|_HOST_FILE$|^(WABP_APPLICATION_IMAGE|WABP_OPERATOR_CONSOLE_IMAGE|WABP_POSTGRES_IMAGE|WABP_REDIS_IMAGE|WABP_SHARED_VOLUME_PREFIX|WABP_INTEGRATION_NETWORK|WABP_MANAGED_RUNTIME_LAUNCH_MODE|WABP_RELEASE_MODE|WABP_RELEASE_SOURCE_COMMIT|WABP_RELEASE_IMAGE_MANIFEST_SHA256|WABP_COORDINATED_RELEASE_DIGEST|PATH|HOME|LD_PRELOAD|NODE_OPTIONS)$/u;

/** Installation-owned settings the broker supplies from its own environment. */
const INSTALLATION_ENV = [
  'WABP_APPLICATION_IMAGE',
  'WABP_OPERATOR_CONSOLE_IMAGE',
  'WABP_SHARED_VOLUME_PREFIX',
  'WABP_INTEGRATION_NETWORK',
  'WABP_POSTGRES_NETWORK_ALIAS',
  'WABP_REDIS_NETWORK_ALIAS',
  'DATABASE_URL',
  'REDIS_URL',
  'SECRET_ENCRYPTION_KEY',
  'SECRET_ENCRYPTION_KEY_FILE',
  'WAAPS_INDEX_URL',
  'WABS_INDEX_URL',
  // Former name, read by docker-compose.yml when the new one is unset.
  'PLUGIN_OFFICIAL_REGISTRY_URL',
  'WABP_ARCHIVE_PUBLIC_URL',
  'WABP_DEFAULT_SEARXNG_URL',
  'NODE_ENV'
] as const;

export interface StandaloneBrokerOptions {
  socketPath: string;
  runtimeRoot: string;
  repoRoot: string;
  env: NodeJS.ProcessEnv;
  run?: (args: string[], env: NodeJS.ProcessEnv) => Promise<{ exitCode: number; output: string }>;
  log?: (line: string) => void;
}

export interface StandaloneBrokerResult {
  schemaVersion: 'topomare.wabp.lifecycle-result.v1';
  action: BrokerRequest['action'];
  runtimeBindingId: string;
  requestId: string;
  status: 'succeeded' | 'failed';
  exitCode: number | null;
  output: string;
}

export class StandaloneLifecycleBroker {
  private readonly queues = new Map<string, Promise<unknown>>();
  private readonly run: NonNullable<StandaloneBrokerOptions['run']>;
  private readonly log: (line: string) => void;

  constructor(private readonly options: StandaloneBrokerOptions) {
    this.run = options.run ?? runDocker(options.repoRoot);
    this.log = options.log ?? ((line) => console.log(line));
  }

  /** Handles one raw request line; never throws. */
  async handle(raw: string): Promise<StandaloneBrokerResult | { error: string }> {
    let request: BrokerRequest;
    try {
      request = REQUEST_SCHEMA.parse(JSON.parse(raw));
    } catch {
      return { error: 'invalid request' };
    }
    const previous = this.queues.get(request.runtimeBindingId) ?? Promise.resolve();
    const next = previous.catch(() => undefined).then(() => this.execute(request));
    this.queues.set(request.runtimeBindingId, next);
    try {
      return await next;
    } finally {
      if (this.queues.get(request.runtimeBindingId) === next) this.queues.delete(request.runtimeBindingId);
    }
  }

  private async execute(request: BrokerRequest): Promise<StandaloneBrokerResult> {
    const result = (status: 'succeeded' | 'failed', exitCode: number | null, output: string): StandaloneBrokerResult => ({
      schemaVersion: 'topomare.wabp.lifecycle-result.v1',
      action: request.action,
      runtimeBindingId: request.runtimeBindingId,
      requestId: request.requestId,
      status,
      exitCode: status === 'succeeded' ? 0 : (exitCode === 0 ? 1 : exitCode),
      output: boundedOutput(output)
    });
    if (request.action === 'status') {
      // Recovery state is the host broker's; Docker's restart policy keeps standalone bots up.
      return result('failed', 1, 'The standalone broker does not track recovery state.');
    }
    let target: { envFile: string; envMap: Record<string, string> };
    try {
      target = this.findEnvFile(request.runtimeBindingId);
    } catch (error) {
      return result('failed', 1, error instanceof Error ? error.message : String(error));
    }
    let project: string;
    try {
      project = botProjectName(this.options.env, envFileProjectKey(target.envFile));
    } catch (error) {
      return result('failed', 1, error instanceof Error ? error.message : String(error));
    }
    const env = this.composeEnv(target.envMap);
    let overlay: string | null;
    try {
      overlay = botComposeOverlay(this.options.env);
    } catch (error) {
      return result('failed', 1, error instanceof Error ? error.message : String(error));
    }
    const base = ['compose', '-f', 'docker-compose.yml', '-f', 'docker-compose.external-infra.yml',
      ...(overlay ? ['-f', overlay] : []), '-p', project, '--profile', 'account-runtime'];
    const args = request.action === 'stop'
      ? [...base, 'stop', 'bot']
      : [...base, 'up', '-d', '--no-build', ...(env.WABP_APPLICATION_IMAGE?.includes('@sha256:') ? ['--pull', 'never'] : []), '--force-recreate', 'bot'];
    this.log(`[lifecycle-broker] ${request.action} ${request.runtimeBindingId} (${project})`);
    const outcome = await this.run(args, env);
    this.log(`[lifecycle-broker] ${request.action} ${request.runtimeBindingId} exited ${outcome.exitCode}`);
    return result(outcome.exitCode === 0 ? 'succeeded' : 'failed', outcome.exitCode, outcome.output);
  }

  /** The one `.env.*` file in the runtime root whose RUNTIME_BINDING_ID is the requested binding. */
  private findEnvFile(runtimeBindingId: string): { envFile: string; envMap: Record<string, string> } {
    const root = this.options.runtimeRoot;
    const matches: Array<{ envFile: string; envMap: Record<string, string> }> = [];
    for (const name of readdirSync(root)) {
      if (!/^\.env\.[A-Za-z0-9_.-]+$/u.test(name)) continue;
      const file = path.join(root, name);
      const stats = statSync(file);
      if (!stats.isFile() || stats.size > ENV_FILE_MAX_BYTES) continue;
      const envMap = readEnvMapFromText(readFileSync(file, 'utf8'));
      if (envMap.RUNTIME_BINDING_ID?.trim() === runtimeBindingId) matches.push({ envFile: name, envMap });
    }
    if (matches.length !== 1) {
      throw new Error(matches.length
        ? `Several runtime env files claim binding ${runtimeBindingId}.`
        : `No runtime env file for binding ${runtimeBindingId}.`);
    }
    return matches[0]!;
  }

  private composeEnv(envMap: Record<string, string>): NodeJS.ProcessEnv {
    const env: NodeJS.ProcessEnv = {};
    for (const [key, value] of Object.entries(envMap)) {
      if (/^[A-Z][A-Z0-9_]*$/u.test(key) && !DENIED_ENV.test(key)) env[key] = value;
    }
    for (const key of INSTALLATION_ENV) {
      const value = this.options.env[key];
      if (value !== undefined) env[key] = value;
    }
    env.PATH = '/usr/local/sbin:/usr/local/bin:/usr/sbin:/usr/bin:/sbin:/bin';
    env.HOME = '/tmp';
    return env;
  }
}

/**
 * Optional installation-wide Compose file applied to every bot (resource limits, cgroup placement...).
 * It comes from the broker's own environment, never from a request or an account env file.
 */
export function botComposeOverlay(env: NodeJS.ProcessEnv): string | null {
  const file = env.WABP_BOT_COMPOSE_OVERLAY?.trim();
  if (!file) return null;
  if (!path.isAbsolute(file) || !existsSync(file) || !statSync(file).isFile()) {
    throw new Error('WABP_BOT_COMPOSE_OVERLAY must name an existing file by absolute path.');
  }
  return file;
}

/**
 * Compose project of one bot: `<prefix>-<env file key>`. The prefix (WABP_BOT_PROJECT_PREFIX, broker
 * environment only, default `wa-bot`) keeps two installations on one Docker host apart.
 */
export function botProjectName(env: NodeJS.ProcessEnv, projectKey: string): string {
  const prefix = env.WABP_BOT_PROJECT_PREFIX?.trim() || 'wa-bot';
  if (!/^[a-z0-9][a-z0-9-]{0,40}$/u.test(prefix)) {
    throw new Error('WABP_BOT_PROJECT_PREFIX must be lowercase letters, digits and dashes.');
  }
  return composeProjectName(projectKey).replace(/^wa-bot-/u, `${prefix}-`);
}

function envFileProjectKey(envFile: string): string {
  return envFile.startsWith('.env.') ? envFile.slice('.env.'.length) : envFile.replace(/^\.+/, '');
}

function boundedOutput(output: string): string {
  const bytes = Buffer.from(output, 'utf8');
  return bytes.length <= MAX_OUTPUT_BYTES ? output : bytes.subarray(bytes.length - MAX_OUTPUT_BYTES + 64).toString('utf8');
}

function runDocker(repoRoot: string) {
  return (args: string[], env: NodeJS.ProcessEnv) => new Promise<{ exitCode: number; output: string }>((resolve) => {
    const child = spawn('docker', args, { cwd: repoRoot, env, stdio: ['ignore', 'pipe', 'pipe'] });
    let output = '';
    const append = (chunk: Buffer) => {
      output += chunk.toString('utf8');
      if (output.length > 4 * MAX_OUTPUT_BYTES) output = output.slice(-2 * MAX_OUTPUT_BYTES);
    };
    child.stdout.on('data', append);
    child.stderr.on('data', append);
    const timer = setTimeout(() => child.kill('SIGTERM'), COMMAND_TIMEOUT_MS);
    child.on('error', (error) => { clearTimeout(timer); resolve({ exitCode: 127, output: error.message }); });
    child.on('close', (code) => { clearTimeout(timer); resolve({ exitCode: code ?? 1, output }); });
  });
}

export function startStandaloneLifecycleBroker(options: StandaloneBrokerOptions): net.Server {
  const broker = new StandaloneLifecycleBroker(options);
  if (existsSync(options.socketPath)) rmSync(options.socketPath);
  // The client half-closes after its request line; keep our side open to answer it.
  const server = net.createServer({ allowHalfOpen: true }, (socket) => {
    let buffer = '';
    let handled = false;
    socket.setTimeout(15_000, () => { if (!handled) socket.destroy(); });
    socket.on('data', (chunk: Buffer) => {
      if (handled) return;
      buffer += chunk.toString('utf8');
      if (Buffer.byteLength(buffer) > MAX_REQUEST_BYTES) { socket.destroy(); return; }
      const newline = buffer.indexOf('\n');
      if (newline < 0) return;
      handled = true;
      socket.setTimeout(0);
      void broker.handle(buffer.slice(0, newline)).then((response) => socket.end(`${JSON.stringify(response)}\n`));
    });
    socket.on('error', () => undefined);
  });
  server.listen(options.socketPath, () => {
    chmodSync(options.socketPath, 0o660);
    (options.log ?? console.log)(`[lifecycle-broker] Listening on ${options.socketPath}`);
  });
  return server;
}

if (require.main === module) {
  botComposeOverlay(process.env);
  botProjectName(process.env, 'check');
  const server = startStandaloneLifecycleBroker({
    socketPath: process.env.WABP_LIFECYCLE_BROKER_SOCKET?.trim() || STANDALONE_LIFECYCLE_SOCKET,
    runtimeRoot: process.env.WABP_RUNTIME_CONFIG_ROOT?.trim() || '/runtime-bindings',
    repoRoot: process.cwd(),
    env: process.env
  });
  const stop = () => server.close(() => process.exit(0));
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
