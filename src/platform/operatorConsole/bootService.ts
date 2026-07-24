import { existsSync, mkdirSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { composeEnvFileArgs, dockerComposeCommand, resolveOperatorConsoleRunCommand, type CommandSpec } from './processUtils';
import { normalizeComposeInfraMode, readEnvMap } from './envFile';

export interface OperatorConsoleBootServiceResult {
  serviceName: string;
  unitPath: string;
  warnings: string[];
}

export interface OperatorConsoleBootServiceState extends OperatorConsoleBootServiceResult {
  supported: boolean;
  enabled: boolean;
}

interface CommandResult {
  status: number | null;
  stdout: string;
  stderr: string;
  error?: Error | undefined;
}

interface BootServiceDeps {
  platform?: NodeJS.Platform | undefined;
  env?: NodeJS.ProcessEnv | undefined;
  homeDir?: string | undefined;
  commandSpec?: CommandSpec | undefined;
  runCommand?: ((command: string, args: string[]) => CommandResult) | undefined;
  commandExists?: ((command: string) => boolean) | undefined;
}

export function setOperatorConsoleBootServiceEnabled(input: {
  repoRoot: string;
  envFile: string;
  enabled: boolean;
  deps?: BootServiceDeps | undefined;
}): OperatorConsoleBootServiceResult {
  const deps = input.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const descriptor = resolveOperatorConsoleBootService({
    repoRoot: input.repoRoot,
    envFile: input.envFile,
    deps
  });

  if (useDockerRestartPolicy(deps)) {
    return setDockerBootRestartPolicy(input, descriptor, deps);
  }

  if (platform !== 'linux') {
    if (input.enabled) {
      throw new Error('Starting the operator console on machine boot is supported on Linux systemd hosts.');
    }
    return { ...descriptor, warnings: [] };
  }

  const commandExists = deps.commandExists ?? defaultCommandExists;
  if (!commandExists('systemctl')) {
    if (input.enabled) {
      throw new Error('systemctl is required to start the operator console on machine boot.');
    }
    return { ...descriptor, warnings: [] };
  }

  if (input.enabled) {
    mkdirSync(path.dirname(descriptor.unitPath), { recursive: true });
    writeFileSync(descriptor.unitPath, systemdUnit(input.repoRoot, input.envFile, deps.commandSpec), 'utf8');
    runSystemctl(['--user', 'daemon-reload'], deps);
    runSystemctl(['--user', 'enable', descriptor.serviceName], deps);
    const warnings = enableLingerBestEffort(deps);
    return { ...descriptor, warnings };
  }

  if (existsSync(descriptor.unitPath)) {
    const disableResult = runSystemctl(['--user', 'disable', descriptor.serviceName], deps, { allowFailure: true });
    rmSync(descriptor.unitPath, { force: true });
    runSystemctl(['--user', 'daemon-reload'], deps, { allowFailure: true });
    const warnings = disableResult.status === 0 ? [] : [`systemctl disable reported: ${commandDetail(disableResult)}`];
    return { ...descriptor, warnings };
  }

  return { ...descriptor, warnings: [] };
}

export function getOperatorConsoleBootServiceState(input: {
  repoRoot: string;
  envFile: string;
  deps?: BootServiceDeps | undefined;
}): OperatorConsoleBootServiceState {
  const deps = input.deps ?? {};
  const platform = deps.platform ?? process.platform;
  const descriptor = resolveOperatorConsoleBootService({
    repoRoot: input.repoRoot,
    envFile: input.envFile,
    deps
  });

  if (useDockerRestartPolicy(deps)) {
    return getDockerBootRestartPolicyState(input, descriptor, deps);
  }

  if (platform !== 'linux') {
    return {
      ...descriptor,
      supported: false,
      enabled: false,
      warnings: ['Starting the operator console on machine boot is supported on Linux systemd hosts.']
    };
  }

  const commandExists = deps.commandExists ?? defaultCommandExists;
  if (!commandExists('systemctl')) {
    return {
      ...descriptor,
      supported: false,
      enabled: false,
      warnings: ['systemctl is required to start the operator console on machine boot.']
    };
  }

  const result = runSystemctl(['--user', 'is-enabled', descriptor.serviceName], deps, { allowFailure: true });
  const detail = commandDetail(result);
  const enabled = result.status === 0;
  return {
    ...descriptor,
    supported: true,
    enabled,
    warnings: enabled || isExpectedDisabledState(detail) ? [] : [`systemctl is-enabled reported: ${detail}`]
  };
}

export function resolveOperatorConsoleBootService(input: {
  repoRoot: string;
  envFile: string;
  deps?: BootServiceDeps | undefined;
}): {
  serviceName: string;
  unitPath: string;
} {
  const deps = input.deps ?? {};
  const env = deps.env ?? process.env;
  const homeDir = deps.homeDir ?? os.homedir();
  const configHome = env.XDG_CONFIG_HOME || path.join(homeDir, '.config');
  const serviceName = `wa-bot-operator-console-${serviceSuffix(input.envFile)}.service`;
  return {
    serviceName,
    unitPath: path.join(configHome, 'systemd', 'user', serviceName)
  };
}

function systemdUnit(repoRoot: string, envFile: string, commandSpec: CommandSpec | undefined): string {
  const resolvedCommand = commandSpec ?? resolveOperatorConsoleRunCommand(
    repoRoot,
    process.platform,
    envFile,
    composeInfraModeForEnv(repoRoot, envFile)
  );
  return [
    '[Unit]',
    'Description=WA Bot Operator Console',
    'After=network-online.target',
    '',
    '[Service]',
    'Type=simple',
    `WorkingDirectory=${systemdPath(repoRoot)}`,
    `Environment=${systemdQuote('NO_OPEN=1')}`,
    `ExecStart=${[resolvedCommand.command, ...resolvedCommand.args].map(systemdQuote).join(' ')}`,
    'Restart=on-failure',
    'RestartSec=5',
    '',
    '[Install]',
    'WantedBy=default.target',
    ''
  ].join('\n');
}

function composeInfraModeForEnv(repoRoot: string, envFile: string) {
  const envPath = path.resolve(repoRoot, envFile);
  const exampleEnvPath = path.resolve(repoRoot, '.env.docker.example');
  return normalizeComposeInfraMode(readEnvMap(envPath, exampleEnvPath).COMPOSE_INFRA_MODE);
}

function serviceSuffix(envFile: string): string {
  const raw = envFile === '.env' ? 'default' : envFile.replace(/^\.+/, '');
  return raw
    .replace(/[^A-Za-z0-9]+/g, '-')
    .replace(/^-+|-+$/g, '') || 'default';
}

function systemdQuote(value: string): string {
  return `"${value.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

function systemdPath(value: string): string {
  return value.replace(/\\/g, '\\\\').replace(/\s/g, (match) => `\\x${match.charCodeAt(0).toString(16).padStart(2, '0')}`);
}

function runSystemctl(
  args: string[],
  deps: BootServiceDeps,
  options: { allowFailure?: boolean | undefined } = {}
): CommandResult {
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const result = runCommand('systemctl', args);
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`systemctl ${args.join(' ')} failed: ${commandDetail(result)}`);
  }
  return result;
}

function enableLingerBestEffort(deps: BootServiceDeps): string[] {
  const commandExists = deps.commandExists ?? defaultCommandExists;
  if (!commandExists('loginctl')) {
    return ['loginctl was not found; the user service may start on login instead of machine boot.'];
  }

  const user = (deps.env ?? process.env).USER || os.userInfo().username;
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const current = runCommand('loginctl', ['show-user', user, '--property=Linger', '--value']);
  if (current.status === 0 && current.stdout.trim() === 'yes') {
    return [];
  }

  const enable = runCommand('loginctl', ['enable-linger', user]);
  if (enable.status === 0) {
    return [];
  }
  return [`loginctl enable-linger failed; the service may start on login instead of machine boot: ${commandDetail(enable)}`];
}

function commandDetail(result: CommandResult): string {
  return result.stderr.trim() || result.stdout.trim() || result.error?.message || `exit ${result.status ?? 'unknown'}`;
}

function isExpectedDisabledState(detail: string): boolean {
  return /^(disabled|not-found)\b/i.test(detail.trim());
}

function useDockerRestartPolicy(deps: BootServiceDeps): boolean {
  const marker = (deps.env ?? process.env).WA_BOT_CONTAINER_RUNTIME?.trim().toLowerCase();
  return marker === 'docker' || marker === 'container' || marker === 'true' || marker === '1';
}

function setDockerBootRestartPolicy(
  input: { repoRoot: string; envFile: string; enabled: boolean },
  descriptor: { serviceName: string; unitPath: string },
  deps: BootServiceDeps
): OperatorConsoleBootServiceResult {
  const warnings: string[] = [];
  const restartPolicy = input.enabled ? 'unless-stopped' : 'no';
  for (const service of dockerBootServices(input.repoRoot, input.envFile)) {
    const ids = dockerComposeServiceContainerIds(input.repoRoot, input.envFile, service, deps);
    if (!ids.length) {
      warnings.push(`Docker Compose service ${service} has no container to update.`);
      continue;
    }
    for (const id of ids) {
      runRequiredCommand('docker', ['update', '--restart', restartPolicy, id], deps);
    }
  }
  return { ...descriptor, warnings };
}

function getDockerBootRestartPolicyState(
  input: { repoRoot: string; envFile: string },
  descriptor: { serviceName: string; unitPath: string },
  deps: BootServiceDeps
): OperatorConsoleBootServiceState {
  const warnings: string[] = [];
  const enabledStates: boolean[] = [];
  for (const service of dockerBootServices(input.repoRoot, input.envFile)) {
    const ids = dockerComposeServiceContainerIds(input.repoRoot, input.envFile, service, deps, { allowFailure: true });
    if (!ids.length) {
      enabledStates.push(false);
      warnings.push(`Docker Compose service ${service} has no container to inspect.`);
      continue;
    }
    for (const id of ids) {
      const result = runRequiredCommand(
        'docker',
        ['inspect', '--format', '{{.HostConfig.RestartPolicy.Name}}', id],
        deps,
        { allowFailure: true }
      );
      if (result.status !== 0) {
        enabledStates.push(false);
        warnings.push(`Docker restart policy inspect failed for ${service}: ${commandDetail(result)}`);
        continue;
      }
      enabledStates.push(dockerRestartPolicyStartsOnBoot(result.stdout.trim()));
    }
  }
  return {
    ...descriptor,
    supported: true,
    enabled: enabledStates.length > 0 && enabledStates.every(Boolean),
    warnings
  };
}

function dockerBootServices(repoRoot: string, envFile: string): string[] {
  return composeInfraModeForEnv(repoRoot, envFile) === 'external'
    ? ['operator-console']
    : ['postgres', 'redis', 'operator-console'];
}

function dockerComposeServiceContainerIds(
  repoRoot: string,
  envFile: string,
  service: string,
  deps: BootServiceDeps,
  options: { allowFailure?: boolean | undefined } = {}
): string[] {
  const command = dockerComposeCommand([
    ...composeEnvFileArgs(envFile, undefined, composeInfraModeForEnv(repoRoot, envFile)),
    'ps',
    '-q',
    service
  ], deps.platform ?? process.platform);
  const result = runRequiredCommand(command.command, command.args, deps, options);
  if (result.status !== 0) {
    return [];
  }
  return result.stdout.split(/\r?\n/).map((entry) => entry.trim()).filter(Boolean);
}

function dockerRestartPolicyStartsOnBoot(policy: string): boolean {
  return policy === 'always' || policy === 'unless-stopped';
}

function runRequiredCommand(
  command: string,
  args: string[],
  deps: BootServiceDeps,
  options: { allowFailure?: boolean | undefined } = {}
): CommandResult {
  const runCommand = deps.runCommand ?? defaultRunCommand;
  const result = runCommand(command, args);
  if (!options.allowFailure && result.status !== 0) {
    throw new Error(`${command} ${args.join(' ')} failed: ${commandDetail(result)}`);
  }
  return result;
}

function defaultRunCommand(command: string, args: string[]): CommandResult {
  const result = spawnSync(command, args, { encoding: 'utf8', timeout: 10000 });
  return {
    status: result.status,
    stdout: result.stdout || '',
    stderr: result.stderr || '',
    error: result.error
  };
}

function defaultCommandExists(command: string): boolean {
  for (const directory of (process.env.PATH || '').split(path.delimiter)) {
    if (directory && existsSync(path.join(directory, command))) {
      return true;
    }
  }
  return false;
}
