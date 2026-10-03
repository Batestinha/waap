export type ConfigRecord = Record<string, unknown>;

export function mergeConfigPaths(
  currentConfig: ConfigRecord,
  nextConfig: ConfigRecord,
  paths: readonly string[]
): ConfigRecord {
  const config = cloneConfigRecord(currentConfig);
  for (const path of paths) {
    if (path && hasConfigPath(nextConfig, path)) {
      setConfigPath(config, path, valueAtConfigPath(nextConfig, path));
    }
  }
  return config;
}

export function valueAtConfigPath(config: ConfigRecord, path: string): unknown {
  return path.split('.').filter(Boolean).reduce<unknown>(
    (current, segment) => asConfigRecord(current)[segment],
    config
  );
}

export function hasConfigPath(config: ConfigRecord, path: string): boolean {
  const segments = path.split('.').filter(Boolean);
  let current: unknown = config;
  for (const segment of segments) {
    const record = asConfigRecord(current);
    if (!(segment in record)) {
      return false;
    }
    current = record[segment];
  }
  return true;
}

function setConfigPath(config: ConfigRecord, path: string, value: unknown): void {
  const segments = path.split('.').filter(Boolean);
  let current = config;
  for (const segment of segments.slice(0, -1)) {
    const next = asConfigRecord(current[segment]);
    current[segment] = next;
    current = next;
  }
  const key = segments.at(-1);
  if (key) {
    current[key] = value;
  }
}

function cloneConfigRecord(value: ConfigRecord): ConfigRecord {
  return asConfigRecord(JSON.parse(JSON.stringify(value)));
}

function asConfigRecord(value: unknown): ConfigRecord {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? { ...(value as ConfigRecord) }
    : {};
}
