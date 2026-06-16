import { request as httpRequest } from 'node:http';

export interface CommandSpec {
  command: string;
  args: string[];
  display: string;
}

export function dockerComposeCommand(args: string[], platform = process.platform): CommandSpec {
  return {
    command: platform === 'win32' ? 'docker.exe' : 'docker',
    args: ['compose', ...args],
    display: `docker compose ${args.join(' ')}`
  };
}

export function composeEnvFileArgs(envFile: string): string[] {
  void envFile;
  return [];
}

export function resolveOperatorConsoleRunCommand(_repoRoot: string, platform = process.platform, envFile = '.env'): CommandSpec {
  void envFile;
  return dockerComposeCommand([...composeEnvFileArgs(envFile), 'up', 'bot', 'operator-console'], platform);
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
