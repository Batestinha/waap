import { existsSync } from 'node:fs';

export interface ContainerRuntimeProbe {
  env?: NodeJS.ProcessEnv | undefined;
  fileExists?: ((path: string) => boolean) | undefined;
}

const CONTAINER_MARKER_FILES = ['/.dockerenv', '/run/.containerenv'] as const;

export function isContainerRuntime(input: ContainerRuntimeProbe = {}): boolean {
  const env = input.env ?? process.env;
  const fileExists = input.fileExists ?? existsSync;
  const marker = env.WA_BOT_CONTAINER_RUNTIME?.trim().toLowerCase();
  if (marker === 'docker' || marker === 'container' || marker === 'true' || marker === '1') {
    return true;
  }
  return CONTAINER_MARKER_FILES.some((path) => fileExists(path));
}

export function assertContainerRuntime(processName: string, composeCommand: string, input: ContainerRuntimeProbe = {}): void {
  if (isContainerRuntime(input)) {
    return;
  }
  throw new Error(`${processName} must run in the Docker container runtime. Use \`${composeCommand}\` from the host.`);
}
