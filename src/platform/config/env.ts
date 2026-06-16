import path from 'node:path';
import { existsSync } from 'node:fs';
import dotenv from 'dotenv';

export const DEFAULT_BOT_ENV_FILE = '.env.docker';

export interface LoadedRuntimeEnv {
  env: NodeJS.ProcessEnv;
  envFile: string;
  envPath: string;
}

export function selectedBotEnvFile(env: NodeJS.ProcessEnv = process.env): string {
  return env.BOT_ENV_FILE?.trim() || DEFAULT_BOT_ENV_FILE;
}

export function resolveBotEnvPath(
  envFile: string = selectedBotEnvFile(),
  cwd: string = process.cwd()
): string {
  return path.resolve(cwd, envFile);
}

export function loadRuntimeEnv(
  env: NodeJS.ProcessEnv = process.env,
  cwd: string = process.cwd()
): LoadedRuntimeEnv {
  const envFile = selectedBotEnvFile(env);
  const envPath = resolveBotEnvPath(envFile, cwd);
  const dotenvPath = runtimeEnvPathForLoad(envPath, cwd, env);
  const targetEnv = env === process.env ? process.env : { ...env };

  dotenv.config({
    path: dotenvPath,
    processEnv: targetEnv,
    quiet: true
  });

  return {
    env: targetEnv,
    envFile,
    envPath
  };
}

function runtimeEnvPathForLoad(envPath: string, cwd: string, env: NodeJS.ProcessEnv): string {
  if (existsSync(envPath) || (env.NODE_ENV ?? process.env.NODE_ENV) !== 'test') {
    return envPath;
  }
  return path.resolve(cwd, '.env.docker.example');
}
