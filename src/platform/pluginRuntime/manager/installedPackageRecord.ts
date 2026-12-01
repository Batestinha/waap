import { isDeepStrictEqual } from 'node:util';

/**
 * Whether a verified artifact's package manifest still matches the installation record. The record is the parse
 * the installing host made: a host older than a manifest field drops it (0.3.46 and `hostContracts`, 12-01), so after
 * a core upgrade the artifact on disk declares more than the record holds. Only fields the record never held may
 * differ; everything the record did hold must be identical. The artifact's checksum was verified before this, so the
 * disk copy is the authentic one and the caller loads it.
 */
export function installedPackageMatchesRecord(onDisk: unknown, recordParsed: unknown, recordRaw: unknown): boolean {
  if (isDeepStrictEqual(onDisk, recordParsed)) return true;
  return isDeepStrictEqual(heldBy(onDisk, recordRaw), heldBy(recordParsed, recordRaw));
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/** `value` restricted to the object keys present in `shape` (the stored JSON), recursively. */
function heldBy(value: unknown, shape: unknown): unknown {
  if (isPlainObject(value) && isPlainObject(shape)) {
    return Object.fromEntries(Object.keys(shape).filter((key) => key in value).map((key) => [key, heldBy(value[key], shape[key])]));
  }
  if (Array.isArray(value) && Array.isArray(shape) && value.length === shape.length) {
    return value.map((item, index) => heldBy(item, shape[index]));
  }
  return value;
}
