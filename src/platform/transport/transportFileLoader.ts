import { constants as bufferConstants } from 'node:buffer';
import { readFile, stat } from 'node:fs/promises';
import { TransportFileTooLargeError } from './transportErrors';
import type { TransportFile } from './transportTypes';

export { OUTBOUND_DOCUMENT_MAX_BYTES } from '../../../packages/plugin-sdk/src/transport-limits';

/** Largest Buffer supported by this Node.js runtime. */
export const NODE_BUFFER_MAX_BYTES = bufferConstants.MAX_LENGTH;

/** Largest input whose base64 representation can fit in one Node.js string. */
export const NODE_BASE64_MAX_INPUT_BYTES = Math.floor(bufferConstants.MAX_STRING_LENGTH / 4) * 3;

export interface TransportFileLoadOptions {
  operation: string;
  maxBytes?: number | undefined;
}

export interface TransportFileLoaderDependencies {
  stat(path: string): Promise<{ size: number }>;
  readFile(path: string): Promise<Buffer>;
}

const defaultDependencies: TransportFileLoaderDependencies = { stat, readFile };

/**
 * Load an outbound file only after checking its declared and observed sizes.
 *
 * Path-backed files are checked before the read and the resulting buffer is
 * checked again so a file that grows between stat and read is still rejected.
 */
export async function loadTransportFileBuffer(
  file: TransportFile,
  options: TransportFileLoadOptions,
  dependencies: TransportFileLoaderDependencies = defaultDependencies
): Promise<Buffer> {
  const maxBytes = normalizedMaxBytes(options.maxBytes ?? NODE_BUFFER_MAX_BYTES);
  if (file.buffer !== undefined) {
    assertTransportFileSize(file, file.buffer.length, maxBytes, options.operation);
    return file.buffer;
  }
  if (!file.path) {
    throw new Error(`Transport file ${file.filename} does not include a buffer or path.`);
  }

  const initialSizeBytes = (await dependencies.stat(file.path)).size;
  assertTransportFileSize(file, initialSizeBytes, maxBytes, options.operation);
  const buffer = await dependencies.readFile(file.path);
  assertTransportFileSize(file, buffer.length, maxBytes, options.operation);
  return buffer;
}

export function assertTransportFileSize(
  file: Pick<TransportFile, 'filename'>,
  sizeBytes: number,
  maxBytes: number,
  operation: string
): void {
  if (sizeBytes <= normalizedMaxBytes(maxBytes)) {
    return;
  }
  throw new TransportFileTooLargeError({
    filename: file.filename,
    operation,
    sizeBytes,
    maxBytes
  });
}

function normalizedMaxBytes(value: number): number {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RangeError('Transport file maximum size must be a non-negative safe integer.');
  }
  return value;
}
