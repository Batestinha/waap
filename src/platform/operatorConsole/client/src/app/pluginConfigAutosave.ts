export type ConfigRecord = Record<string, unknown>;

/** Merge only the edited text and its translations, preserving sibling edits
 * whose responses may have arrived while translation was running. */
export function mergeTranslatedTextField(current: ConfigRecord, rootPath: string, fieldPath: Array<string | number>, savedControl: unknown): ConfigRecord {
  const next = structuredClone(current);
  const root = rootPath.split('.');
  const at = (value: unknown, parts: Array<string | number>) => parts.reduce<unknown>((row, key) => row && typeof row === 'object' ? (row as Record<string | number, unknown>)[key] : undefined, value);
  const set = (parts: Array<string | number>, value: unknown) => {
    let parent = next as Record<string | number, unknown>;
    for (const key of parts.slice(0, -1)) {
      if (!parent[key] || typeof parent[key] !== 'object') parent[key] = {};
      parent = parent[key] as Record<string | number, unknown>;
    }
    parent[parts.at(-1)!] = structuredClone(value);
  };
  if (fieldPath.length === 3 && fieldPath[0] === 'catalogs') {
    const catalogs = at(savedControl, ['catalogs']);
    for (const locale of Object.keys(asConfigRecord(catalogs))) {
      const value = at(catalogs, [locale, fieldPath[2]!]);
      if (typeof value === 'string') set([...root, 'catalogs', locale, fieldPath[2]!], value);
    }
  } else if (fieldPath.at(-2) === '$text') {
    // The source locale and its text must arrive together after a language
    // correction. Keep sibling template edits outside this object untouched.
    const textPath = fieldPath.slice(0, -2);
    set([...root, ...textPath], at(savedControl, textPath));
  }
  return next;
}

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
