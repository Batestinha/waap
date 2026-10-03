import { constants as bufferConstants } from 'node:buffer';
import { describe, expect, it, vi } from 'vitest';
import {
  assertTransportFileSize,
  loadTransportFileBuffer,
  NODE_BASE64_MAX_INPUT_BYTES,
  OUTBOUND_DOCUMENT_MAX_BYTES
} from '../src/platform/transport/transportFileLoader';
import {
  isDefinitelyNotSentTransportError,
  TransportFileTooLargeError
} from '../src/platform/transport/transportErrors';

describe('transport file loader', () => {
  it('publishes the fixed document cap and derives the base64 ceiling from this Node runtime', () => {
    expect(OUTBOUND_DOCUMENT_MAX_BYTES).toBe(104_857_600);
    expect(NODE_BASE64_MAX_INPUT_BYTES).toBe(Math.floor(bufferConstants.MAX_STRING_LENGTH / 4) * 3);
  });

  it('accepts the exact document limit without allocating a 100 MiB fixture', async () => {
    const buffer = { length: OUTBOUND_DOCUMENT_MAX_BYTES } as unknown as Buffer;

    await expect(loadTransportFileBuffer({
      filename: 'exact.pdf',
      mimeType: 'application/pdf',
      buffer
    }, {
      operation: 'sendDocument',
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    })).resolves.toBe(buffer);
  });

  it('returns a typed definitely-not-sent error at limit plus one', () => {
    let thrown: unknown;
    try {
      assertTransportFileSize(
        { filename: 'too-large.pdf' },
        OUTBOUND_DOCUMENT_MAX_BYTES + 1,
        OUTBOUND_DOCUMENT_MAX_BYTES,
        'sendDocument'
      );
    } catch (error) {
      thrown = error;
    }

    expect(thrown).toBeInstanceOf(TransportFileTooLargeError);
    expect(isDefinitelyNotSentTransportError(thrown)).toBe(true);
    expect(thrown).toMatchObject({
      certainty: 'not_sent',
      code: 'file_too_large',
      operation: 'sendDocument',
      filename: 'too-large.pdf',
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    });
  });

  it('rejects an oversized path from stat before reading it', async () => {
    const readFile = vi.fn(async () => Buffer.from('must not be read'));

    await expect(loadTransportFileBuffer({
      filename: 'oversized.html',
      mimeType: 'text/html',
      path: '/archive/oversized.html'
    }, {
      operation: 'sendDocument',
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    }, {
      stat: vi.fn(async () => ({ size: OUTBOUND_DOCUMENT_MAX_BYTES + 1 })),
      readFile
    })).rejects.toBeInstanceOf(TransportFileTooLargeError);

    expect(readFile).not.toHaveBeenCalled();
  });

  it('rechecks the observed buffer when a path grows after stat', async () => {
    const racedBuffer = { length: OUTBOUND_DOCUMENT_MAX_BYTES + 1 } as unknown as Buffer;

    await expect(loadTransportFileBuffer({
      filename: 'raced.pdf',
      mimeType: 'application/pdf',
      path: '/archive/raced.pdf'
    }, {
      operation: 'sendDocument',
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    }, {
      stat: vi.fn(async () => ({ size: OUTBOUND_DOCUMENT_MAX_BYTES })),
      readFile: vi.fn(async () => racedBuffer)
    })).rejects.toMatchObject({
      sizeBytes: OUTBOUND_DOCUMENT_MAX_BYTES + 1,
      maxBytes: OUTBOUND_DOCUMENT_MAX_BYTES
    });
  });
});
