import { closeSync, constants, fstatSync, lstatSync, openSync, readFileSync } from 'node:fs';
import { isAbsolute, normalize } from 'node:path';
import { z } from 'zod';

/** Configuration building blocks shared by the host's settings and a deployment integration's own settings. */

export const optionalUrlString = z
  .string()
  .optional()
  .default('')
  .refine((value) => value === '' || z.string().url().safeParse(value).success, 'Invalid url');

export const commaSeparatedList = z
  .preprocess((value) => {
    if (Array.isArray(value)) {
      return value;
    }
    return String(value ?? '').split(',').map((entry) => entry.trim()).filter(Boolean);
  }, z.array(z.string()));

export const optionalGroupId = z.preprocess((value) => (
  value === undefined || value === '' ? undefined : value
), z.coerce.number().int().min(1).max(2_147_483_647).optional());

export function readStrictDeploymentSecretFile(
  filePath: string,
  variableName: string,
  expectedGroupId?: number | undefined,
  expectedOwnerId?: number | undefined
): string {
  if (filePath === '') {
    return '';
  }
  if (filePath.trim() !== filePath || !isAbsolute(filePath) || normalize(filePath) !== filePath) {
    throw new Error(`${variableName} must be an exact absolute path.`);
  }

  let descriptor: number | undefined;
  try {
    const pathStat = lstatSync(filePath);
    if (!pathStat.isFile() || pathStat.isSymbolicLink()) {
      throw new Error('not a regular file');
    }
    descriptor = openSync(filePath, constants.O_RDONLY | constants.O_NOFOLLOW);
    const before = fstatSync(descriptor);
    const permissions = before.mode & 0o777;
    const receiverGroupReadable = expectedGroupId !== undefined;
    if (
      !before.isFile()
      || before.nlink !== 1
      || before.dev !== pathStat.dev
      || before.ino !== pathStat.ino
      || (receiverGroupReadable
        ? permissions !== 0o440
          || before.gid !== expectedGroupId
          || (expectedOwnerId !== undefined && before.uid !== expectedOwnerId)
        : ![0o400, 0o440, 0o600, 0o640].includes(permissions))
      || (before.mode & 0o7000) !== 0
      || before.size < 16
      || before.size > 8_193
    ) {
      throw new Error('unsafe secret file metadata');
    }

    const bytes = readFileSync(descriptor);
    const after = fstatSync(descriptor);
    if (
      after.dev !== before.dev
      || after.ino !== before.ino
      || after.size !== before.size
      || after.mtimeMs !== before.mtimeMs
      || after.ctimeMs !== before.ctimeMs
      || bytes.byteLength !== before.size
    ) {
      throw new Error('secret file changed while being read');
    }
    const decoded = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
    const value = decoded.endsWith('\n') ? decoded.slice(0, -1) : decoded;
    if (
      value.trim() !== value
      || value.length < 16
      || value.length > 8_192
      || /[\r\n\0]/u.test(value)
    ) {
      throw new Error('invalid secret bytes');
    }
    return value;
  } catch {
    throw new Error(`${variableName} is configured but its secret file is unavailable or unsafe.`);
  } finally {
    if (descriptor !== undefined) {
      closeSync(descriptor);
    }
  }
}
