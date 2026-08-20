import { request as httpRequest } from 'node:http';
import type { ComposeInfraMode } from './types';

export interface CommandSpec {
  command: string;
  args: string[];
  display: string;
}

export const EXTERNAL_INFRA_COMPOSE_FILE = 'docker-compose.external-infra.yml';
export const PRODUCTION_COMPOSE_FILE = 'docker-compose.production.yml';

export function dockerComposeCommand(args: string[], platform = process.platform): CommandSpec {
  return {
    command: platform === 'win32' ? 'docker.exe' : 'docker',
    args: ['compose', ...args],
    display: `docker compose ${args.join(' ')}`
  };
}

export function composeEnvFileArgs(
  envFile: string,
  projectKey?: string | undefined,
  infraMode: ComposeInfraMode = 'local',
  deploymentMode: 'development' | 'release' = 'development'
): string[] {
  const args: string[] = [];
  if (deploymentMode === 'release' || infraMode === 'external') {
    args.push('-f', 'docker-compose.yml');
  }
  if (deploymentMode === 'release') {
    args.push('-f', PRODUCTION_COMPOSE_FILE);
  }
  if (infraMode === 'external') {
    args.push('-f', EXTERNAL_INFRA_COMPOSE_FILE);
  }
  if (!envFile || envFile === '.env') {
    return args;
  }
  return [...args, '--env-file', envFile, '-p', composeProjectName(projectKey ?? envFileProjectKey(envFile))];
}

export function composeProjectName(projectKey: string): string {
  return `wa-bot-${safeComposeComponent(projectKey)}`;
}

export function resolveOperatorConsoleRunCommand(
  _repoRoot: string,
  platform = process.platform,
  envFile = '.env',
  infraMode: ComposeInfraMode = 'local'
): CommandSpec {
  return dockerComposeCommand([...composeEnvFileArgs(envFile, undefined, infraMode), 'up', 'operator-console'], platform);
}

export function sendSignalToPid(
  pid: number,
  signal: NodeJS.Signals,
  options: { platform?: NodeJS.Platform | undefined; kill?: typeof process.kill | undefined } = {}
): { target: number } {
  if (!Number.isInteger(pid) || pid <= 0) {
    throw new Error(`Invalid process id: ${pid}`);
  }
  const platform = options.platform ?? process.platform;
  const kill = options.kill ?? process.kill;
  const targets = platform === 'win32' ? [pid] : [-pid, pid];
  let lastError: unknown;
  for (const target of targets) {
    try {
      kill(target, signal);
      return { target };
    } catch (error) {
      lastError = error;
      if ((error as NodeJS.ErrnoException).code !== 'ESRCH') {
        throw error;
      }
    }
  }
  throw lastError ?? new Error(`Process ${pid} is not running.`);
}

export function isAppHealthResponding(input: {
  host?: string | undefined;
  port: number;
  timeoutMs?: number | undefined;
  request?: typeof httpRequest | undefined;
}): Promise<boolean> {
  const request = input.request ?? httpRequest;
  return new Promise((resolve) => {
    const req = request(
      {
        host: input.host ?? '127.0.0.1',
        port: input.port,
        path: '/health',
        method: 'GET',
        timeout: input.timeoutMs ?? 500
      },
      (response) => {
        response.resume();
        resolve(response.statusCode === 200);
      }
    );
    req.on('error', () => resolve(false));
    req.on('timeout', () => {
      req.destroy();
      resolve(false);
    });
    req.end();
  });
}

function envFileProjectKey(envFile: string): string {
  const trimmed = envFile.trim().replace(/^.*[/\\]/, '');
  return trimmed.startsWith('.env.') ? trimmed.slice('.env.'.length) : trimmed.replace(/^\.+/, '');
}

function safeComposeComponent(value: string): string {
  const safe = String(value || 'instance')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '');
  return safe || 'instance';
}
