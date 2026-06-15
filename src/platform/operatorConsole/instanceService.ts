import { appendFileSync, mkdirSync } from 'node:fs';
import { spawn, type ChildProcess } from 'node:child_process';
import path from 'node:path';
import type {
  BotInstanceMetadata,
  BotInstanceSettings,
  BotInstanceState,
  BotRuntimeState,
  OperatorConsoleConfig,
  CreateBotInstanceInput,
  ExternalBotState,
  LauncherState,
  ManagedExitState,
  RemoteAccessSettingsState
} from './types';
import {
  DEFAULT_BOT_ENV_FILE,
  EDITABLE_ENV_KEYS,
  listBotEnvFiles,
  loadInstanceSettings,
  normalizeCreateInstanceInput,
  normalizeSettings,
  readEnvMap,
  readEnvText,
  resolveInstanceMetadata,
  selectedBotEnvFile,
  settingsToEnvUpdates,
  writeEnvFile
} from './envFile';
import {
  normalizeRemoteAccessSettings,
  remoteAccessRestartRequired,
  remoteAccessSettingsToEnvUpdates,
  remoteAccessViewFromConfig,
  remoteAccessViewFromEnvMap,
  REMOTE_ACCESS_ENV_KEYS
} from './remoteAccessSettings';
import {
  cleanupPidFile,
  getPidFileState,
  isAppHealthResponding,
  isDatabasePortListening,
  isLocalDatabaseUrl,
  removePidFile,
  resolveBotRunCommand,
  sendSignalToPid,
  writePidFile,
  type CommandSpec
} from './processUtils';
import { setOperatorConsoleBootServiceEnabled } from './bootService';

interface ManagedRuntime {
  process: ChildProcess | null;
  label: string | null;
  startedAt: string | null;
  exit: ManagedExitState | null;
  generation: number;
  logs: string[];
}

interface OperatorConsoleInstanceServiceDeps {
  setBootServiceEnabled?: typeof setOperatorConsoleBootServiceEnabled | undefined;
}

export class OperatorConsoleInstanceService {
  private readonly managed = new Map<string, ManagedRuntime>();
  private readonly launcherLogs: string[] = [];
  private readonly migrationRecoveryServices = ['postgres', 'redis'];
  private readonly databasePreflightTimeoutMs = 500;
  private readonly databaseStartupTimeoutMs = 30000;
  private readonly databaseStartupPollMs = 1000;
  private readonly setBootServiceEnabled: typeof setOperatorConsoleBootServiceEnabled;

  constructor(private readonly config: OperatorConsoleConfig, deps: OperatorConsoleInstanceServiceDeps = {}) {
    this.setBootServiceEnabled = deps.setBootServiceEnabled ?? setOperatorConsoleBootServiceEnabled;
  }

  async launcherState(): Promise<LauncherState> {
    const instances = await Promise.all(this.listEnvFiles().map((envFile) => this.instanceState(envFile)));
    const selected = selectedBotEnvFile(process.env);
    const selectedInstance = instances.find((instance) => instance.envFile === selected) ?? instances[0];
    return {
      selectedEnvFile: selectedInstance?.envFile ?? DEFAULT_BOT_ENV_FILE,
      ...(selectedInstance ? { selectedInstance } : {}),
      instances,
      launcher: {
        host: this.config.host,
        port: this.config.port,
        publicOrigin: this.config.publicOrigin,
        remoteEnabled: this.config.remoteEnabled,
        requireAuth: this.config.requireAuth,
        logs: this.launcherLogs.join('')
      }
    };
  }

  listEnvFiles(): string[] {
    return listBotEnvFiles(this.config.repoRoot);
  }

  async instanceState(envFile: string): Promise<BotInstanceState> {
    this.assertKnownEnvFile(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const runtime = this.managed.get(envFile);
    const external = runtime?.process ? null : await this.findExternalBot(metadata, false, envFile);
    return {
      ...metadata,
      settings: loadInstanceSettings(envMap, metadata.envPath),
      bot: {
        running: Boolean(runtime?.process) || Boolean(external),
        managed: Boolean(runtime?.process),
        external,
        pid: runtime?.process?.pid ?? external?.pid ?? null,
        task: runtime?.label ?? external?.source ?? null,
        startedAt: runtime?.startedAt ?? null,
        exit: runtime?.exit ?? null
      },
      logs: this.instanceLogs(envFile)
    };
  }

  createInstance(rawInput: unknown): void {
    const input = normalizeCreateInstanceInput(rawInput);
    this.createNormalizedInstance(input);
  }

  remoteAccessSettings(): RemoteAccessSettingsState {
    const envFile = selectedBotEnvFile(process.env);
    this.assertKnownEnvFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const effective = remoteAccessViewFromConfig(this.config);
    const saved = remoteAccessViewFromEnvMap(envMap);
    return {
      envFile,
      envPath: this.envPathForFile(envFile),
      effective,
      saved,
      restartRequired: remoteAccessRestartRequired(effective, saved)
    };
  }

  saveRemoteAccessSettings(rawSettings: unknown): RemoteAccessSettingsState {
    const envFile = selectedBotEnvFile(process.env);
    this.assertKnownEnvFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const current = remoteAccessViewFromEnvMap(envMap);
    const normalized = normalizeRemoteAccessSettings(rawSettings, envMap);
    if (normalized.settings.startOnBoot || current.startOnBoot !== normalized.settings.startOnBoot) {
      const result = this.setBootServiceEnabled({
        repoRoot: this.config.repoRoot,
        envFile,
        enabled: normalized.settings.startOnBoot
      });
      const action = normalized.settings.startOnBoot ? 'Enabled' : 'Disabled';
      this.appendLauncherLog(`[operator-console] ${action} machine boot service ${result.serviceName}.`);
      for (const warning of result.warnings) {
        this.appendLauncherLog(`[operator-console] ${warning}`);
      }
    }
    writeEnvFile(
      this.envPathForFile(envFile),
      this.readEnvText(envFile),
      remoteAccessSettingsToEnvUpdates(normalized),
      REMOTE_ACCESS_ENV_KEYS
    );
    this.appendLauncherLog(`[operator-console] Saved remote access settings to ${envFile}; restart required to apply bind/auth changes.`);
    return this.remoteAccessSettings();
  }

  saveSettings(envFile: string, rawSettings: unknown): void {
    this.assertKnownEnvFile(envFile);
    const settings = normalizeSettings(rawSettings);
    writeEnvFile(
      this.envPathForFile(envFile),
      this.readEnvText(envFile),
      settingsToEnvUpdates(settings),
      EDITABLE_ENV_KEYS
    );
    this.appendInstanceLog(envFile, 'Saved WhatsApp runtime settings.');
  }

  async startBot(envFile: string, rawSettings?: unknown): Promise<void> {
    this.assertKnownEnvFile(envFile);
    if (rawSettings !== undefined) {
      this.saveSettings(envFile, rawSettings);
    }
    const runtime = this.ensureRuntime(envFile);
    if (runtime.process) {
      this.appendInstanceLog(envFile, 'Bot is already running.');
      return;
    }

    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    const duplicate = await this.findExternalBot(metadata, true, envFile);
    if (duplicate) {
      runtime.exit = {
        task: 'duplicate-check',
        code: null,
        signal: null,
        exitedAt: new Date().toISOString(),
        reason: duplicate.message
      };
      this.appendInstanceLog(envFile, duplicate.message);
      return;
    }

    const childEnv = { ...process.env, ...envMap, BOT_ENV_FILE: envFile };
    const generation = runtime.generation + 1;
    runtime.generation = generation;
    runtime.exit = null;
    runtime.startedAt = new Date().toISOString();
    await this.preflightDatabaseThenRunMigration(envFile, metadata, childEnv, generation);
  }

  async stopBot(envFile: string): Promise<void> {
    this.assertKnownEnvFile(envFile);
    const runtime = this.ensureRuntime(envFile);
    const env = this.envForFile(envFile);
    const envMap = this.readEnvMap(envFile);
    const metadata = this.metadataFor(envFile, env, envMap);
    if (runtime.process) {
      const child = runtime.process;
      const label = runtime.label ?? 'process';
      this.appendInstanceLog(envFile, `Stopping ${label} process ${child.pid}.`);
      runtime.generation += 1;
      await this.stopManagedChild(envFile, child, label);
      return;
    }

    const pidState = getPidFileState(metadata.pidPath);
    if (pidState.alive && pidState.pid) {
      this.appendInstanceLog(envFile, `Stopping PID-file bot process ${pidState.pid}.`);
      await this.stopPidFileProcess(envFile, metadata.pidPath, pidState.pid);
      return;
    }

    if (pidState.exists) {
      removePidFile(metadata.pidPath);
      this.appendInstanceLog(envFile, `Removed stale PID file ${metadata.pidPath}.`);
    }

    if (await isAppHealthResponding({ port: metadata.appPort })) {
      this.appendInstanceLog(
        envFile,
        `Bot is responding on APP_PORT ${metadata.appPort}, but no live PID file exists. Stop that external process manually, then start it with the operator console.`
      );
      return;
    }

    this.appendInstanceLog(envFile, 'No operator-console-managed or PID-file bot process is running.');
  }

  async shutdown(): Promise<void> {
    const children: ChildProcess[] = [];
    for (const [envFile, runtime] of this.managed) {
      if (runtime.process) {
        children.push(runtime.process);
        void this.stopBot(envFile);
      }
    }
    await Promise.all(children.map((child) => this.waitForProcessExit(child, 5000)));
  }

  appendLauncherLog(message: string): void {
    this.pushBounded(this.launcherLogs, normalizeLogLine(message));
  }

  private createNormalizedInstance(input: CreateBotInstanceInput): void {
    if (!input.envFile?.startsWith('.env.')) {
      throw new Error('New bot env files must use the .env.<name> format.');
    }
    if (this.listEnvFiles().includes(input.envFile)) {
      throw new Error(`${input.envFile} already exists.`);
    }
    const updates = {
      BOT_INSTANCE_ID: input.botInstanceId,
      APP_PORT: String(input.appPort),
      APP_BASE_URL: input.appBaseUrl ?? `http://localhost:${input.appPort}`,
      WA_AUTH_STRATEGY: 'local',
      WA_LOCAL_AUTH_PATH: input.waLocalAuthPath ?? `.wwebjs_auth/${input.botInstanceId}`,
      ...settingsToEnvUpdates(input.settings)
    };
    writeEnvFile(this.envPathForFile(input.envFile), this.readEnvText(DEFAULT_BOT_ENV_FILE), updates, EDITABLE_ENV_KEYS);
    this.appendInstanceLog(input.envFile, `Created bot config ${input.envFile}.`);
  }

  private async preflightDatabaseThenRunMigration(
    envFile: string,
    metadata: BotInstanceMetadata,
    childEnv: NodeJS.ProcessEnv,
    generation: number
  ): Promise<void> {
    const runtime = this.ensureRuntime(envFile);
    if (!isLocalDatabaseUrl(childEnv.DATABASE_URL)) {
      this.runMigrationThenBot(envFile, metadata, childEnv, generation);
      return;
    }

    const listening = await isDatabasePortListening({
      databaseUrl: childEnv.DATABASE_URL,
      timeoutMs: this.databasePreflightTimeoutMs
    });
    if (generation !== runtime.generation) {
      runtime.startedAt = null;
      return;
    }
    if (listening) {
      this.appendInstanceLog(envFile, 'Database preflight passed; local database port is listening.');
      this.runMigrationThenBot(envFile, metadata, childEnv, generation);
      return;
    }

    this.appendInstanceLog(
      envFile,
      `Database preflight failed; starting Docker services before migrations: ${this.migrationRecoveryServices.join(', ')}.`
    );
    this.runManagedProcess(
      envFile,
      'database preflight',
      { command: dockerCommand(), args: ['compose', 'up', '-d', ...this.migrationRecoveryServices], display: `docker compose up -d ${this.migrationRecoveryServices.join(' ')}` },
      childEnv,
      generation,
      async (dockerCode) => {
        const currentRuntime = this.ensureRuntime(envFile);
        if (generation !== currentRuntime.generation) {
          currentRuntime.startedAt = null;
          return;
        }
        if (dockerCode !== 0) {
          currentRuntime.startedAt = null;
          return;
        }
        const ready = await this.waitForDatabasePort(childEnv.DATABASE_URL);
        if (generation !== currentRuntime.generation) {
          currentRuntime.startedAt = null;
          return;
        }
        if (!ready) {
          currentRuntime.startedAt = null;
          this.appendInstanceLog(envFile, `Database did not start listening within ${this.databaseStartupTimeoutMs}ms.`);
          return;
        }
        this.appendInstanceLog(envFile, 'Database is listening; applying migrations.');
        this.runMigrationThenBot(envFile, metadata, childEnv, generation);
      }
    );
  }

  private runMigrationThenBot(
    envFile: string,
    metadata: BotInstanceMetadata,
    childEnv: NodeJS.ProcessEnv,
    generation: number
  ): void {
    this.appendInstanceLog(envFile, 'Applying database migrations before starting the bot.');
    this.runManagedProcess(
      envFile,
      'migration',
      { command: npmCommand(), args: ['run', 'prisma:migrate'], display: 'npm run prisma:migrate' },
      childEnv,
      generation,
      async (code) => {
        const runtime = this.ensureRuntime(envFile);
        if (generation !== runtime.generation) {
          runtime.startedAt = null;
          return;
        }
        if (code !== 0) {
          runtime.startedAt = null;
          return;
        }
        this.appendInstanceLog(envFile, 'Database migrations applied.');
        const duplicateAfterMigration = await this.findExternalBot(metadata, true, envFile);
        if (duplicateAfterMigration) {
          runtime.startedAt = null;
          runtime.exit = {
            task: 'duplicate-check',
            code: null,
            signal: null,
            exitedAt: new Date().toISOString(),
            reason: duplicateAfterMigration.message
          };
          this.appendInstanceLog(envFile, duplicateAfterMigration.message);
          return;
        }
        this.runManagedProcess(envFile, 'bot', resolveBotRunCommand(this.config.repoRoot), childEnv, generation);
      }
    );
  }

  private runManagedProcess(
    envFile: string,
    label: string,
    commandSpec: CommandSpec,
    childEnv: NodeJS.ProcessEnv,
    generation: number,
    onExit?: ((code: number | null, signal: NodeJS.Signals | null, generation: number) => Promise<void> | void) | undefined
  ): void {
    const runtime = this.ensureRuntime(envFile);
    const child = spawn(commandSpec.command, commandSpec.args, {
      cwd: this.config.repoRoot,
      env: childEnv,
      stdio: ['ignore', 'pipe', 'pipe'],
      detached: process.platform !== 'win32'
    });
    runtime.process = child;
    runtime.label = label;
    this.appendInstanceLog(envFile, `Running ${label}: ${commandSpec.display} (pid ${child.pid}).`);

    const metadata = this.metadataFor(envFile, childEnv, childEnv as Record<string, string>);
    if (label === 'bot' && child.pid) {
      writePidFile(metadata.pidPath, child.pid);
      this.appendInstanceLog(envFile, `Wrote PID file ${metadata.pidPath}.`);
    }

    child.stdout?.on('data', (chunk) => this.appendInstanceLog(envFile, chunk.toString()));
    child.stderr?.on('data', (chunk) => this.appendInstanceLog(envFile, chunk.toString()));
    child.on('error', (error) => {
      this.appendInstanceLog(envFile, `${label} failed to start: ${error.message}`);
    });
    child.on('exit', (code, signal) => {
      runtime.exit = { task: label, code, signal, exitedAt: new Date().toISOString() };
      this.appendInstanceLog(envFile, `${label} exited with code=${code ?? 'null'} signal=${signal ?? 'null'}.`);
      if (label === 'bot' && child.pid) {
        cleanupPidFile(metadata.pidPath, child.pid);
        this.appendInstanceLog(envFile, `Cleaned PID file ${metadata.pidPath}.`);
      }
      if (runtime.process === child) {
        runtime.process = null;
        runtime.label = null;
      }
      if (label === 'bot') {
        runtime.startedAt = null;
      }
      const exitResult = onExit?.(code, signal, generation);
      if (exitResult && typeof exitResult.catch === 'function') {
        exitResult.catch((error: unknown) => this.appendInstanceLog(envFile, error instanceof Error ? error.message : String(error)));
      }
    });
  }

  private async findExternalBot(
    metadata: BotInstanceMetadata,
    cleanStalePid: boolean,
    envFile: string
  ): Promise<ExternalBotState | null> {
    const pidState = getPidFileState(metadata.pidPath);
    if (pidState.alive) {
      return {
        source: 'pid-file',
        pid: pidState.pid,
        port: metadata.appPort,
        message: `Bot appears to already be running from PID file ${metadata.pidPath} (pid ${pidState.pid}). Not starting another bot.`
      };
    }
    if (pidState.exists && cleanStalePid) {
      removePidFile(metadata.pidPath);
      this.appendInstanceLog(envFile, `Removed stale PID file ${metadata.pidPath}.`);
    }
    if (await isAppHealthResponding({ port: metadata.appPort })) {
      return {
        source: 'health',
        pid: null,
        port: metadata.appPort,
        message: `Bot appears to already be running on APP_PORT ${metadata.appPort} (/health responded). Not starting another bot.`
      };
    }
    return null;
  }

  private async stopManagedChild(envFile: string, child: ChildProcess, label: string): Promise<void> {
    if (!child.pid) {
      child.kill('SIGINT');
      return;
    }
    if (!this.signalPidForStop(envFile, child.pid, label, 'SIGINT')) {
      return;
    }
    if (await this.waitForProcessExit(child, this.config.stopTimeoutMs.graceful)) {
      return;
    }
    this.appendInstanceLog(envFile, `${label} did not exit after ${this.config.stopTimeoutMs.graceful}ms; sending SIGTERM.`);
    if (!this.signalPidForStop(envFile, child.pid, label, 'SIGTERM')) {
      return;
    }
    if (await this.waitForProcessExit(child, this.config.stopTimeoutMs.terminate)) {
      return;
    }
    this.appendInstanceLog(envFile, `${label} did not exit after SIGTERM; sending SIGKILL.`);
    if (!this.signalPidForStop(envFile, child.pid, label, 'SIGKILL')) {
      return;
    }
    await this.waitForProcessExit(child, this.config.stopTimeoutMs.kill);
  }

  private async stopPidFileProcess(envFile: string, pidPath: string, pid: number): Promise<void> {
    if (!this.signalPidForStop(envFile, pid, 'PID-file bot', 'SIGINT')) {
      return;
    }
    if (await waitForPidExit(pid, this.config.stopTimeoutMs.graceful)) {
      cleanupPidFile(pidPath, pid);
      this.appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
      return;
    }
    this.appendInstanceLog(envFile, `PID-file bot did not exit after ${this.config.stopTimeoutMs.graceful}ms; sending SIGTERM.`);
    if (!this.signalPidForStop(envFile, pid, 'PID-file bot', 'SIGTERM')) {
      return;
    }
    if (await waitForPidExit(pid, this.config.stopTimeoutMs.terminate)) {
      cleanupPidFile(pidPath, pid);
      this.appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
      return;
    }
    this.appendInstanceLog(envFile, 'PID-file bot did not exit after SIGTERM; sending SIGKILL.');
    if (!this.signalPidForStop(envFile, pid, 'PID-file bot', 'SIGKILL')) {
      return;
    }
    if (await waitForPidExit(pid, this.config.stopTimeoutMs.kill)) {
      cleanupPidFile(pidPath, pid);
      this.appendInstanceLog(envFile, `Cleaned PID file ${pidPath}.`);
      return;
    }
    this.appendInstanceLog(envFile, `PID-file bot process ${pid} is still alive after SIGKILL.`);
  }

  private signalPidForStop(envFile: string, pid: number, label: string, signal: NodeJS.Signals): boolean {
    try {
      const { target } = sendSignalToPid(pid, signal);
      const targetDescription = target < 0 ? `process group ${Math.abs(target)}` : `process ${target}`;
      this.appendInstanceLog(envFile, `Sent ${signal} to ${label} ${targetDescription}.`);
      return true;
    } catch (error) {
      this.appendInstanceLog(envFile, `Failed to send ${signal} to ${label} ${pid}: ${error instanceof Error ? error.message : String(error)}`);
      return false;
    }
  }

  private waitForProcessExit(child: ChildProcess, timeoutMs: number): Promise<boolean> {
    return new Promise((resolve) => {
      if (child.exitCode !== null || child.signalCode !== null) {
        resolve(true);
        return;
      }
      const timeout = setTimeout(() => resolve(false), timeoutMs);
      timeout.unref();
      child.once('exit', () => {
        clearTimeout(timeout);
        resolve(true);
      });
    });
  }

  private async waitForDatabasePort(databaseUrl: string | undefined): Promise<boolean> {
    const deadline = Date.now() + this.databaseStartupTimeoutMs;
    while (Date.now() <= deadline) {
      if (await isDatabasePortListening({ databaseUrl, timeoutMs: this.databasePreflightTimeoutMs })) {
        return true;
      }
      await sleep(this.databaseStartupPollMs);
    }
    return false;
  }

  private ensureRuntime(envFile: string): ManagedRuntime {
    let runtime = this.managed.get(envFile);
    if (!runtime) {
      runtime = { process: null, label: null, startedAt: null, exit: null, generation: 0, logs: [] };
      this.managed.set(envFile, runtime);
    }
    return runtime;
  }

  private instanceLogs(envFile: string): string {
    return this.ensureRuntime(envFile).logs.join('');
  }

  private appendInstanceLog(envFile: string, message: string): void {
    const text = normalizeLogLine(message);
    const runtime = this.ensureRuntime(envFile);
    this.pushBounded(runtime.logs, text);
    this.appendDiskLog(envFile, text);
  }

  private appendDiskLog(envFile: string, text: string): void {
    try {
      const env = this.envForFile(envFile);
      const envMap = this.readEnvMap(envFile);
      const metadata = this.metadataFor(envFile, env, envMap);
      mkdirSync(path.dirname(metadata.logPath), { recursive: true });
      appendFileSync(metadata.logPath, text, 'utf8');
    } catch (error) {
      this.appendLauncherLog(`[operator-console] failed to write ${envFile} log: ${error instanceof Error ? error.message : String(error)}`);
    }
  }

  private pushBounded(target: string[], text: string): void {
    target.push(text);
    while (target.length > this.config.logLimit) {
      target.shift();
    }
  }

  private assertKnownEnvFile(envFile: string): void {
    if (!this.listEnvFiles().includes(envFile)) {
      throw new Error(`Unknown bot env file: ${envFile}`);
    }
  }

  private envForFile(envFile: string): NodeJS.ProcessEnv {
    return { ...process.env, BOT_ENV_FILE: envFile };
  }

  private envPathForFile(envFile: string): string {
    return path.resolve(this.config.repoRoot, envFile);
  }

  private readEnvText(envFile: string): string {
    return readEnvText(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private readEnvMap(envFile: string): Record<string, string> {
    return readEnvMap(this.envPathForFile(envFile), this.config.exampleEnvPath);
  }

  private metadataFor(envFile: string, env: NodeJS.ProcessEnv, envMap: Record<string, string>): BotInstanceMetadata {
    return resolveInstanceMetadata({
      repoRoot: this.config.repoRoot,
      env: { ...env, BOT_ENV_FILE: envFile },
      envMap
    });
  }
}

function normalizeLogLine(message: string): string {
  return message.endsWith('\n') ? message : `${message}\n`;
}

function dockerCommand(): string {
  return process.platform === 'win32' ? 'docker.exe' : 'docker';
}

function npmCommand(): string {
  return process.platform === 'win32' ? 'npm.cmd' : 'npm';
}

function sleep(ms: number): Promise<void> {
  return new Promise((resolve) => {
    setTimeout(resolve, ms);
  });
}

function waitForPidExit(pid: number, timeoutMs: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (!pidAlive(pid)) {
      resolve(true);
      return;
    }
    const interval = setInterval(() => {
      if (!pidAlive(pid)) {
        clearInterval(interval);
        clearTimeout(timeout);
        resolve(true);
      }
    }, 100);
    const timeout = setTimeout(() => {
      clearInterval(interval);
      resolve(false);
    }, timeoutMs);
    interval.unref();
    timeout.unref();
  });
}

function pidAlive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    return (error as NodeJS.ErrnoException).code === 'EPERM';
  }
}
