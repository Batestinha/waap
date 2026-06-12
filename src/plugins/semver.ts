export const SEMVER_PATTERN = /^\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?$/;
export const SEMVER_RANGE_PATTERN = /^(?:\*|(?:\^|~)?\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?|>=\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?(?:\+[0-9A-Za-z.-]+)?)$/;

export function isSemver(value: string): boolean {
  return SEMVER_PATTERN.test(value);
}

export function isSemverRange(value: string): boolean {
  return SEMVER_RANGE_PATTERN.test(value);
}

export function satisfiesSemverRange(version: string, range: string): boolean {
  if (!isSemver(version) || !isSemverRange(range)) {
    return false;
  }
  if (range === '*') {
    return true;
  }
  if (range.startsWith('>=')) {
    return compareSemver(version, range.slice(2)) >= 0;
  }
  if (range.startsWith('^')) {
    return satisfiesCaret(version, range.slice(1));
  }
  if (range.startsWith('~')) {
    return satisfiesTilde(version, range.slice(1));
  }
  return compareSemver(version, range) === 0;
}

export function compareSemver(left: string, right: string): number {
  const leftParts = semverParts(left);
  const rightParts = semverParts(right);
  for (let index = 0; index < 3; index += 1) {
    const delta = (leftParts[index] ?? 0) - (rightParts[index] ?? 0);
    if (delta !== 0) {
      return delta > 0 ? 1 : -1;
    }
  }
  return 0;
}

function satisfiesCaret(version: string, base: string): boolean {
  const current = semverParts(version);
  const minimum = semverParts(base);
  if (compareSemver(version, base) < 0) {
    return false;
  }
  if (minimum[0] > 0) {
    return current[0] === minimum[0];
  }
  if (minimum[1] > 0) {
    return current[0] === 0 && current[1] === minimum[1];
  }
  return current[0] === 0 && current[1] === 0 && current[2] === minimum[2];
}

function satisfiesTilde(version: string, base: string): boolean {
  const current = semverParts(version);
  const minimum = semverParts(base);
  return compareSemver(version, base) >= 0 && current[0] === minimum[0] && current[1] === minimum[1];
}

function semverParts(version: string): [number, number, number] {
  const [major = '0', minor = '0', patch = '0'] = version.split(/[+-]/, 1)[0]!.split('.');
  return [Number(major), Number(minor), Number(patch)];
}
