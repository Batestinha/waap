/** Keep the Node process allocator out of Chromium's child processes. */
export function chromiumEnvironment(source: NodeJS.ProcessEnv = process.env): NodeJS.ProcessEnv | undefined {
  const preloads = source.LD_PRELOAD?.split(/[\s:]+/).filter(Boolean) ?? [];
  const retained = preloads.filter(value => !/(?:^|\/)libjemalloc\.so(?:\.\d+)*$/.test(value));
  if (retained.length === preloads.length) return undefined;

  // Chromium 151's GPU/renderer startup crashes when it inherits the bot's
  // jemalloc preload. Keep Node's allocator and the browser's process isolation;
  // only change the environment passed to the browser subprocess.
  const environment = { ...source };
  if (retained.length) environment.LD_PRELOAD = retained.join(':');
  else delete environment.LD_PRELOAD;
  delete environment.MALLOC_CONF;
  return environment;
}
