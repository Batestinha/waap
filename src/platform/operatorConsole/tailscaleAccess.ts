import { execFile } from 'node:child_process';
import { existsSync } from 'node:fs';
import path from 'node:path';
import type { OperatorConsoleConfig, TailscaleAccessState } from './types';
import { dockerComposeCommand, type CommandSpec } from './processUtils';
import {
  parseBoolean,
  readEnvMap,
  readEnvText,
  selectedBotEnvFile,
  writeEnvFile
} from './envFile';

const SERVICE_NAME = 'tailscale-operator-console';
const DEFAULT_HOSTNAME = 'wa-bot-operator-console';
const TAILSCALE_SOCKET_ARG = '--socket=/tmp/tailscaled.sock';
const TAILSCALE_START_ON_BOOT_KEY = 'TAILSCALE_OPERATOR_START_ON_BOOT';
const TAILSCALE_RESTART_POLICY_KEY = 'TAILSCALE_OPERATOR_RESTART_POLICY';
const TAILSCALE_ENV_KEYS = [TAILSCALE_START_ON_BOOT_KEY, TAILSCALE_RESTART_POLICY_KEY] as const;
const TAILSCALE_SERVE_HTTPS_PORT = 443;
const TAILSCALE_LEGACY_SERVE_HTTP_PORT = 80;
const TAILSCALE_SERVE_TIMEOUT_MS = 20_000;
const TAILSCALE_STATUS_TIMEOUT_MS = 2_000;
const TAILSCALE_DAEMON_READY_ATTEMPTS = 20;
const TAILSCALE_DAEMON_READY_INTERVAL_MS = 250;
const LOGIN_URL_PATTERN = /https:\/\/login\.tailscale\.com\/[A-Za-z0-9/?=._~:+-]+/;
const MANAGED_RUNTIME_LAUNCH_MODE_ENV = 'WABP_MANAGED_RUNTIME_LAUNCH_MODE';
const MANAGED_RUNTIME_OBSERVE_ONLY_MODE = 'observe-only';

export interface CommandResult {
  status: number;
  stdout: string;
  stderr: string;
}

export type RunCommand = (
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number | undefined }
) => Promise<CommandResult>;

export interface TailscaleAccessServiceDeps {
  runCommand?: RunCommand | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  sleep?: ((delayMs: number) => Promise<void>) | undefined;
}

interface ParsedTailscaleStatus {
  loggedIn: boolean;
  tailscaleIp: string | null;
  dnsName: string | null;
  authUrl: string | null;
}

interface ComposeServiceAvailability {
  available: boolean;
  lastError: string | null;
}

export class TailscaleAccessService {
  private readonly runCommand: RunCommand;
  private readonly env: NodeJS.ProcessEnv;
  private readonly sleep: (delayMs: number) => Promise<void>;

  constructor(private readonly config: OperatorConsoleConfig, deps: TailscaleAccessServiceDeps = {}) {
    this.runCommand = deps.runCommand ?? defaultRunCommand;
    this.env = deps.env ?? process.env;
    this.sleep = deps.sleep ?? defaultSleep;
  }

  async state(): Promise<TailscaleAccessState> {
    if (this.observeOnly()) {
      return this.baseState({
        message: 'Production Tailscale lifecycle is owned by the reviewed release launcher; the operator console has no host Docker access.'
      });
    }
    const [availability, running, logs] = await Promise.all([
      this.serviceAvailability(),
      this.serviceRunning(),
      this.logs()
    ]);
    const { available } = availability;
    if (!available) {
      return this.baseState({
        available,
        running,
        logs,
        message: availability.lastError
          ? 'Tailscale sidecar availability check failed. Check Docker Compose configuration and required environment variables.'
          : 'Tailscale sidecar service is not present in the Compose file.',
        lastError: availability.lastError
      });
    }
    if (!running) {
      return this.baseState({
        available,
        running,
        logs,
        loginUrl: extractLoginUrl(logs),
        message: 'Tailscale sidecar is stopped.'
      });
    }

    const status = await this.tailscaleStatus();
    const serveConfigured = status.loggedIn ? await this.serveIsConfigured() : false;
    const url = status.loggedIn ? this.urlFromStatus(status) : null;
    const originMatches = url === this.config.tailscaleOrigin;
    const serving = serveConfigured && originMatches;
    return this.baseState({
      available,
      running,
      loggedIn: status.loggedIn,
      serving,
      logs,
      loginUrl: status.authUrl ?? extractLoginUrl(logs),
      url: serving ? url : null,
      publicOrigin: serving ? url : null,
      tailscaleIp: status.tailscaleIp,
      dnsName: status.dnsName,
      message: status.loggedIn
        ? serving
          ? 'Tailscale HTTPS Serve is active for the operator console.'
          : serveConfigured && url
            ? 'Tailscale HTTPS Serve does not match the configured central-auth alternate.'
            : 'Tailscale is logged in but HTTPS Serve is not configured yet.'
        : 'Tailscale sidecar is waiting for login.',
      lastError: serveConfigured && url && !originMatches
        ? `Discovered Tailscale origin ${url} does not match ${this.config.tailscaleOrigin}.`
        : null
    });
  }

  async connect(): Promise<TailscaleAccessState> {
    this.assertLifecycleAvailable();
    await this.recreateNetworkNamespaceSidecar(SERVICE_NAME);
    const readiness = await this.waitForTailscaleDaemon(SERVICE_NAME);
    if (readiness.status !== 0) {
      throw new Error(`Tailscale sidecar did not become ready: ${readinessError(readiness)}`);
    }
    let status = await this.tailscaleStatus();
    let loginUrl: string | null = null;

    if (!status.loggedIn) {
      const up = await this.runCompose([
        'exec',
        '-T',
        SERVICE_NAME,
        'tailscale',
        TAILSCALE_SOCKET_ARG,
        'up',
        '--hostname',
        this.hostname(),
        '--accept-dns=false',
        '--timeout=10s'
      ], {
        rejectOnError: false
      });
      loginUrl = extractLoginUrl(`${up.stdout}\n${up.stderr}`);
      status = await this.tailscaleStatus();
      if (!status.loggedIn) {
        const current = await this.state();
        const authUrl = loginUrl ?? status.authUrl ?? current.loginUrl;
        return {
          ...current,
          loginUrl: authUrl,
          message: authUrl ? 'Open the Tailscale login URL to approve the sidecar.' : current.message,
          lastError: authUrl || up.status === 0 ? current.lastError : combinedOutput(up) || current.lastError
        };
      }
    }

    const serve = await this.runCompose([
      'exec',
      '-T',
      SERVICE_NAME,
      'tailscale',
      TAILSCALE_SOCKET_ARG,
      'serve',
      '--yes',
      '--bg',
      `--https=${TAILSCALE_SERVE_HTTPS_PORT}`,
      `http://127.0.0.1:${this.config.port}`
    ], {
      rejectOnError: false,
      timeoutMs: TAILSCALE_SERVE_TIMEOUT_MS
    });
    if (serve.status !== 0) {
      const current = await this.state();
      const output = combinedOutput(serve);
      const authUrl = extractLoginUrl(output);
      return {
        ...current,
        loginUrl: authUrl ?? current.loginUrl,
        message: authUrl
          ? 'Open the Tailscale URL to enable HTTPS Serve for this tailnet, then retry connecting.'
          : 'Tailscale HTTPS Serve failed to configure for the operator console.',
        lastError: output || current.lastError
      };
    }

    await this.disableLegacyHttpServe();

    status = await this.tailscaleStatus();
    const publicOrigin = this.urlFromStatus(status);
    if (publicOrigin && publicOrigin !== this.config.tailscaleOrigin) {
      throw new Error(
        `Discovered Tailscale origin ${publicOrigin} does not match configured alternate ${this.config.tailscaleOrigin}.`
      );
    }

    const current = await this.state();
    if (!publicOrigin) {
      return {
        ...current,
        loginUrl: loginUrl ?? current.loginUrl,
        serving: false,
        url: null,
        publicOrigin: null,
        message: 'Tailscale HTTPS Serve was configured, but the exact alternate origin could not be verified yet.'
      };
    }
    return {
      ...current,
      loginUrl: loginUrl ?? current.loginUrl,
      url: publicOrigin,
      publicOrigin,
      serving: true,
      message: 'Tailscale HTTPS Serve is active for the operator console.'
    };
  }

  async disconnect(): Promise<TailscaleAccessState> {
    this.assertLifecycleAvailable();
    const running = await this.serviceRunning();
    if (running) {
      await this.runCompose(['exec', '-T', SERVICE_NAME, 'tailscale', TAILSCALE_SOCKET_ARG, 'serve', 'reset'], { rejectOnError: false });
      await this.runCompose(['stop', SERVICE_NAME], { rejectOnError: false });
    }
    const current = await this.state();
    return {
      ...current,
      serving: false,
      url: null,
      publicOrigin: null,
      message: 'Tailscale sidecar is stopped. Stored Tailscale identity is preserved in the Docker volume.'
    };
  }

  async setStartOnBoot(enabled: boolean): Promise<TailscaleAccessState> {
    this.assertLifecycleAvailable();
    this.persistTailscaleEnv({
      [TAILSCALE_START_ON_BOOT_KEY]: String(enabled),
      [TAILSCALE_RESTART_POLICY_KEY]: enabled ? 'unless-stopped' : 'no'
    });
    this.env[TAILSCALE_START_ON_BOOT_KEY] = String(enabled);
    this.env[TAILSCALE_RESTART_POLICY_KEY] = enabled ? 'unless-stopped' : 'no';
    return this.state();
  }

  async startOnBootIfEnabled(): Promise<{ enabled: boolean; started: boolean; message: string | null }> {
    if (this.observeOnly()) {
      return {
        enabled: false,
        started: false,
        message: 'Production Tailscale lifecycle is owned by the reviewed release launcher.'
      };
    }
    if (!this.startOnBootEnabled()) {
      return { enabled: false, started: false, message: 'Tailscale sidecar boot start is disabled.' };
    }
    const availability = await this.serviceAvailability();
    if (!availability.available) {
      return {
        enabled: true,
        started: false,
        message: availability.lastError
          ? `Tailscale sidecar availability check failed: ${availability.lastError}`
          : 'Tailscale sidecar service is not present in the Compose file.'
      };
    }
    const result = await this.recreateNetworkNamespaceSidecar(SERVICE_NAME, { rejectOnError: false });
    if (result.status !== 0) {
      return {
        enabled: true,
        started: false,
        message: combinedOutput(result)
      };
    }
    const readiness = await this.waitForTailscaleDaemon(SERVICE_NAME);
    return {
      enabled: true,
      started: readiness.status === 0,
      message: readiness.status === 0
        ? 'Tailscale sidecar started on operator-console boot.'
        : `Tailscale sidecar did not become ready: ${readinessError(readiness)}`
    };
  }

  private async serviceAvailability(serviceName = SERVICE_NAME): Promise<ComposeServiceAvailability> {
    const result = await this.runCompose(['config', '--services'], { rejectOnError: false });
    if (result.status !== 0) {
      return {
        available: false,
        lastError: combinedOutput(result) || `docker compose config --services exited with status ${result.status}`
      };
    }
    return {
      available: result.stdout.split(/\r?\n/).includes(serviceName),
      lastError: null
    };
  }

  private async serviceRunning(serviceName = SERVICE_NAME): Promise<boolean> {
    const result = await this.runCompose(['ps', '--status', 'running', serviceName], { rejectOnError: false });
    return result.status === 0 && result.stdout.includes(serviceName);
  }

  private async logs(serviceName = SERVICE_NAME): Promise<string> {
    const result = await this.runCompose(['logs', '--no-color', '--tail', '80', serviceName], { rejectOnError: false });
    return combinedOutput(result);
  }

  private async tailscaleStatus(serviceName = SERVICE_NAME): Promise<ParsedTailscaleStatus> {
    const result = await this.tailscaleStatusResult(serviceName);
    if (result.status !== 0) {
      return { loggedIn: false, tailscaleIp: null, dnsName: null, authUrl: null };
    }
    try {
      const status = JSON.parse(result.stdout) as {
        AuthURL?: string;
        Self?: {
          Online?: boolean;
          DNSName?: string;
          TailscaleIPs?: string[];
        };
        BackendState?: string;
      };
      const self = status.Self;
      const dnsName = normalizeDnsName(self?.DNSName);
      return {
        loggedIn: status.BackendState === 'Running' || Boolean(self?.Online),
        tailscaleIp: self?.TailscaleIPs?.[0] ?? null,
        dnsName,
        authUrl: status.AuthURL?.trim() || null
      };
    } catch {
      return { loggedIn: false, tailscaleIp: null, dnsName: null, authUrl: null };
    }
  }

  private async serveIsConfigured(): Promise<boolean> {
    const result = await this.runCompose(['exec', '-T', SERVICE_NAME, 'tailscale', TAILSCALE_SOCKET_ARG, 'serve', 'status', '--json'], {
      rejectOnError: false
    });
    if (result.status !== 0) {
      return false;
    }
    const output = result.stdout.trim();
    if (output.length <= 2 || output === 'null' || output === '{}') {
      return false;
    }
    try {
      return hasHttpsServeOnPort(JSON.parse(output), TAILSCALE_SERVE_HTTPS_PORT);
    } catch {
      return output.includes(`https://`) || output.includes(`:${TAILSCALE_SERVE_HTTPS_PORT}`);
    }
  }

  private urlFromStatus(status: ParsedTailscaleStatus, port = TAILSCALE_SERVE_HTTPS_PORT): string | null {
    if (status.dnsName) {
      return `https://${status.dnsName}${port === 443 ? '' : `:${port}`}`;
    }
    return null;
  }

  private async disableLegacyHttpServe(): Promise<void> {
    await this.runCompose([
      'exec',
      '-T',
      SERVICE_NAME,
      'tailscale',
      TAILSCALE_SOCKET_ARG,
      'serve',
      '--yes',
      `--http=${TAILSCALE_LEGACY_SERVE_HTTP_PORT}`,
      'off'
    ], {
      rejectOnError: false,
      timeoutMs: TAILSCALE_SERVE_TIMEOUT_MS
    });
  }

  private persistTailscaleEnv(updates: Record<string, string>): void {
    const envFile = selectedBotEnvFile(this.env);
    const envPath = path.resolve(this.config.repoRoot, envFile);
    const sourceText = readEnvText(envPath, this.config.exampleEnvPath);
    writeEnvFile(envPath, sourceText, updates, TAILSCALE_ENV_KEYS);
  }

  private startOnBootEnabled(): boolean {
    return parseBoolean(this.env[TAILSCALE_START_ON_BOOT_KEY], true);
  }

  private observeOnly(): boolean {
    return this.env[MANAGED_RUNTIME_LAUNCH_MODE_ENV]?.trim() === MANAGED_RUNTIME_OBSERVE_ONLY_MODE;
  }

  private assertLifecycleAvailable(): void {
    if (this.observeOnly()) {
      throw new Error(
        'Production operator-console Tailscale lifecycle is observe-only; use the reviewed host release launcher.'
      );
    }
  }

  private hostname(): string {
    return (this.env.TAILSCALE_OPERATOR_HOSTNAME || DEFAULT_HOSTNAME).trim() || DEFAULT_HOSTNAME;
  }

  private async runCompose(
    args: string[],
    options: { rejectOnError?: boolean; timeoutMs?: number | undefined } = {}
  ): Promise<CommandResult> {
    const command = dockerComposeCommand(args);
    return this.run(command, options);
  }

  private async recreateNetworkNamespaceSidecar(
    serviceName: string,
    options: { rejectOnError?: boolean; timeoutMs?: number | undefined } = {}
  ): Promise<CommandResult> {
    return this.runCompose(['up', '-d', '--force-recreate', '--no-deps', serviceName], options);
  }

  private async waitForTailscaleDaemon(serviceName: string): Promise<CommandResult> {
    let result: CommandResult = { status: 1, stdout: '', stderr: '' };
    for (let attempt = 0; attempt < TAILSCALE_DAEMON_READY_ATTEMPTS; attempt += 1) {
      result = await this.tailscaleStatusResult(serviceName);
      if (result.status === 0) {
        return result;
      }
      if (attempt + 1 < TAILSCALE_DAEMON_READY_ATTEMPTS) {
        await this.sleep(TAILSCALE_DAEMON_READY_INTERVAL_MS);
      }
    }
    return result;
  }

  private tailscaleStatusResult(serviceName: string): Promise<CommandResult> {
    return this.runCompose(['exec', '-T', serviceName, 'tailscale', TAILSCALE_SOCKET_ARG, 'status', '--json'], {
      rejectOnError: false,
      timeoutMs: TAILSCALE_STATUS_TIMEOUT_MS
    });
  }

  private async run(command: CommandSpec, options: { rejectOnError?: boolean; timeoutMs?: number | undefined }): Promise<CommandResult> {
    const result = await this.runCommand(command.command, command.args, {
      cwd: this.config.repoRoot,
      env: this.composeCommandEnv(),
      timeoutMs: options.timeoutMs
    });
    if (options.rejectOnError !== false && result.status !== 0) {
      throw new Error(`${command.display} failed: ${combinedOutput(result) || `exit ${result.status}`}`);
    }
    return result;
  }

  private composeCommandEnv(): NodeJS.ProcessEnv {
    const envFile = selectedBotEnvFile(this.env);
    const envPath = path.resolve(this.config.repoRoot, envFile);
    const envFromFile = existsSync(envPath) ? readEnvMap(envPath, this.config.exampleEnvPath) : {};
    const commandEnv: NodeJS.ProcessEnv = { ...envFromFile };
    for (const [key, value] of Object.entries(this.env)) {
      if (value !== undefined) {
        commandEnv[key] = value;
      }
    }
    return commandEnv;
  }

  private baseState(input: Partial<TailscaleAccessState>): TailscaleAccessState {
    return {
      mode: 'compose-sidecar',
      serviceName: SERVICE_NAME,
      available: false,
      running: false,
      startOnBoot: this.startOnBootEnabled(),
      loggedIn: false,
      serving: false,
      loginUrl: null,
      url: null,
      tailscaleIp: null,
      dnsName: null,
      publicOrigin: null,
      message: null,
      lastError: null,
      logs: '',
      ...input
    };
  }

}

function defaultRunCommand(
  command: string,
  args: string[],
  options: { cwd: string; env: NodeJS.ProcessEnv; timeoutMs?: number | undefined }
): Promise<CommandResult> {
  return new Promise((resolve) => {
    execFile(command, args, {
      cwd: options.cwd,
      env: options.env,
      maxBuffer: 1024 * 1024,
      timeout: options.timeoutMs
    }, (error, stdout, stderr) => {
      const errorCode = (error as NodeJS.ErrnoException | null)?.code;
      resolve({
        status: typeof errorCode === 'number'
          ? errorCode
          : error ? 1 : 0,
        stdout: stdout.toString(),
        stderr: stderr.toString()
      });
    });
  });
}

function defaultSleep(delayMs: number): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, delayMs));
}

function readinessError(result: CommandResult): string {
  return combinedOutput(result) || `Tailscale status exited with status ${result.status}`;
}

function normalizeDnsName(value: string | undefined): string | null {
  const dnsName = value?.trim().replace(/\.$/, '') ?? '';
  return dnsName || null;
}

function extractLoginUrl(text: string): string | null {
  return text.match(LOGIN_URL_PATTERN)?.[0] ?? null;
}

function hasHttpsServeOnPort(value: unknown, port: number): boolean {
  if (!value || typeof value !== 'object') {
    return false;
  }
  const record = value as Record<string, unknown>;
  const tcp = record.TCP;
  if (tcp && typeof tcp === 'object') {
    const handler = (tcp as Record<string, unknown>)[String(port)];
    if (handler && typeof handler === 'object' && (handler as Record<string, unknown>).HTTPS === true) {
      return true;
    }
  }
  const foreground = record.Foreground;
  if (foreground && typeof foreground === 'object') {
    for (const child of Object.values(foreground as Record<string, unknown>)) {
      if (hasHttpsServeOnPort(child, port)) {
        return true;
      }
    }
  }
  const services = record.Services;
  if (services && typeof services === 'object') {
    for (const service of Object.values(services as Record<string, unknown>)) {
      if (hasHttpsServeOnPort(service, port)) {
        return true;
      }
    }
  }
  return false;
}

function combinedOutput(result: CommandResult): string {
  return [result.stdout, result.stderr].filter(Boolean).join('\n').trim();
}
