import { isDeepStrictEqual } from 'node:util';

/**
 * Manifest fields a verified artifact may carry although the installation record never held them: fields an older
 * installing host could not record (0.3.46 and `hostContracts`, 12-01). Each entry is a path; `*` matches any array
 * index. Only fields that need no install-time review belong here; a field that needs operator consent must refuse
 * the load until the plugin is reinstalled through a host that reviews it.
 */
export const UNRECORDED_FIELDS_TAKEN_FROM_ARTIFACT: readonly string[] = ['hostContracts', 'roles.*.administrator',
  'operatorConsole.controls.*.machineRead', 'operatorConsole.controls.*.configurable'];

export interface InstalledPackageComparison {
  matches: boolean;
  /** Paths the record never held whose artifact value was taken (for the load log). */
  tolerated: string[];
  /** Paths the record never held that are not on the allow-list (the reason a load is refused). */
  refused: string[];
}

/**
 * Whether a verified artifact's package manifest still matches the installation record. Everything the record held
 * must be identical; a field it never held may differ only when the allow-list names it. The artifact's checksum was
 * verified before this, so the disk copy is the authentic one and the caller loads it.
 */
export function compareInstalledPackage(onDisk: unknown, recordParsed: unknown, recordRaw: unknown): InstalledPackageComparison {
  if (isDeepStrictEqual(onDisk, recordParsed)) return { matches: true, tolerated: [], refused: [] };
  if (!isDeepStrictEqual(heldBy(onDisk, recordRaw), heldBy(recordParsed, recordRaw))) return { matches: false, tolerated: [], refused: [] };
  const unrecorded: string[] = [];
  collectUnrecorded(onDisk, recordParsed, recordRaw, [], unrecorded);
  const refused = unrecorded.filter((path) => !UNRECORDED_FIELDS_TAKEN_FROM_ARTIFACT.some((allowed) => pathMatches(allowed, path)));
  return { matches: refused.length === 0, tolerated: unrecorded.filter((path) => !refused.includes(path)), refused };
}

/** Back-compatible boolean form. */
export function installedPackageMatchesRecord(onDisk: unknown, recordParsed: unknown, recordRaw: unknown): boolean {
  return compareInstalledPackage(onDisk, recordParsed, recordRaw).matches;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** `value` restricted to the object keys present in `shape` (the stored JSON), recursively. */
function heldBy(value: unknown, shape: unknown): unknown {
  if (isPlainObject(value) && isPlainObject(shape)) {
    return Object.fromEntries(Object.keys(shape).filter((key) => Object.hasOwn(value, key)).map((key) => [key, heldBy(value[key], shape[key])]));
  }
  if (Array.isArray(value) && Array.isArray(shape) && value.length === shape.length) {
    return value.map((item, index) => heldBy(item, shape[index]));
  }
  return value;
}

/** Paths of keys missing from the stored JSON whose artifact value differs from the record's parsed value. */
function collectUnrecorded(onDisk: unknown, parsed: unknown, shape: unknown, path: string[], out: string[]): void {
  if (isPlainObject(onDisk) && isPlainObject(shape)) {
    const parsedObject = isPlainObject(parsed) ? parsed : {};
    for (const key of Object.keys(onDisk)) {
      if (!Object.hasOwn(shape, key)) {
        if (!isDeepStrictEqual(onDisk[key], parsedObject[key])) out.push([...path, key].join('.'));
      } else {
        collectUnrecorded(onDisk[key], parsedObject[key], shape[key], [...path, key], out);
      }
    }
    return;
  }
  if (Array.isArray(onDisk) && Array.isArray(shape) && onDisk.length === shape.length) {
    const parsedArray = Array.isArray(parsed) ? parsed : [];
    onDisk.forEach((item, index) => collectUnrecorded(item, parsedArray[index], shape[index], [...path, String(index)], out));
  }
}

function pathMatches(pattern: string, path: string): boolean {
  const want = pattern.split('.');
  const have = path.split('.');
  return want.length === have.length && want.every((part, index) => part === '*' ? /^\d+$/.test(have[index]!) : part === have[index]);
}
