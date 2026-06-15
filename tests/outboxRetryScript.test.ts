import { OutboxStatus } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { parseOutboxRetryArgs, runOutboxRetry } from '../scripts/outbox-retry';
import type { OpsService, OutboxStatusRecord } from '../src/platform/operations';
import type { OutboxRetryResult, OutboxService } from '../src/platform/outbox/outboxService';

describe('outbox retry script', () => {
  it('rejects invalid flags and missing ids', () => {
    expect(() => parseOutboxRetryArgs([])).toThrow('Missing required --id outboxId.');
    expect(() => parseOutboxRetryArgs(['--bogus'])).toThrow('Unknown argument: --bogus');
    expect(() => parseOutboxRetryArgs(['--id'])).toThrow('Missing value for --id');
  });

  it('prints a sanitized preview without mutating when --confirm is omitted', async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const ops: Pick<OpsService, 'getOutbox'> = {
      getOutbox: vi.fn(async () => record())
    };
    const outbox: Pick<OutboxService, 'retryOutboxMessage'> = {
      retryOutboxMessage: vi.fn()
    };

    await expect(runOutboxRetry({
      argv: ['--id', 'outbox-1'],
      ops,
      outbox,
      stdout,
      stderr
    })).resolves.toEqual({
      id: 'outbox-1',
      confirmed: false,
      outcome: 'preview'
    });

    expect(stdout.output).toContain('FAILED outbox record is eligible for retry.');
    expect(stdout.output).toContain('Repeat with --confirm to queue outbox-1');
    expect(stdout.output).not.toContain('hello there');
    expect(outbox.retryOutboxMessage).not.toHaveBeenCalled();
    expect(stderr.output).toContain('"redacted": true');
  });

  it('queues a retry through the shared outbox service method on confirm', async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const ops: Pick<OpsService, 'getOutbox'> = {
      getOutbox: vi.fn(async () => record())
    };
    const outbox: Pick<OutboxService, 'retryOutboxMessage'> = {
      retryOutboxMessage: vi.fn(async (): Promise<OutboxRetryResult> => ({
        kind: 'updated',
        outboxId: 'outbox-1',
        previousStatus: OutboxStatus.FAILED,
        status: OutboxStatus.PENDING,
        attempts: 3
      }))
    };

    await expect(runOutboxRetry({
      argv: ['--id', 'outbox-1', '--confirm'],
      ops,
      outbox,
      stdout,
      stderr
    })).resolves.toEqual({
      id: 'outbox-1',
      confirmed: true,
      outcome: 'queued'
    });

    expect(outbox.retryOutboxMessage).toHaveBeenCalledWith({ id: 'outbox-1' });
    expect(stdout.output).toContain('Outbox retry queued for outbox-1: FAILED -> PENDING.');
    expect(stderr.output).toContain('"outcome": "queued"');
  });

  it('rejects unknown or SENT records and reports pending/retrying no-ops', async () => {
    const ops: Pick<OpsService, 'getOutbox'> = {
      getOutbox: vi.fn(async (id: string) => id === 'missing' ? null : record({ id }))
    };

    await expect(runOutboxRetry({
      argv: ['--id', 'missing'],
      ops,
      outbox: { retryOutboxMessage: vi.fn() } as never,
      stdout: captureStream(),
      stderr: captureStream()
    })).rejects.toThrow('Outbox record not found: missing');

    await expect(runOutboxRetry({
      argv: ['--id', 'sent', '--confirm'],
      ops,
      outbox: {
        retryOutboxMessage: vi.fn(async (): Promise<OutboxRetryResult> => ({
          kind: 'noop',
          reason: 'already-sent',
          outboxId: 'sent',
          status: OutboxStatus.SENT,
          attempts: 1
        }))
      } as never,
      stdout: captureStream(),
      stderr: captureStream()
    })).rejects.toThrow('Outbox record sent is already SENT and cannot be retried.');

    const stdout = captureStream();
    await expect(runOutboxRetry({
      argv: ['--id', 'pending', '--confirm'],
      ops,
      outbox: {
        retryOutboxMessage: vi.fn(async (): Promise<OutboxRetryResult> => ({
          kind: 'noop',
          reason: 'already-pending',
          outboxId: 'pending',
          status: OutboxStatus.PENDING,
          attempts: 1
        }))
      } as never,
      stdout,
      stderr: captureStream()
    })).resolves.toEqual({
      id: 'pending',
      confirmed: true,
      outcome: 'noop'
    });
    expect(stdout.output).toContain('Outbox record pending is already pending.');
  });
});

function record(input: Partial<OutboxStatusRecord> = {}): OutboxStatusRecord {
  return {
    id: input.id ?? 'outbox-1',
    chatId: input.chatId ?? '120363000000000000@g.us',
    groupDisplayName: input.groupDisplayName ?? 'Ops Group',
    status: input.status ?? OutboxStatus.FAILED,
    attempts: input.attempts ?? 3,
    createdAt: input.createdAt ?? new Date('2026-06-12T00:00:00.000Z'),
    sentAt: input.sentAt ?? null,
    payload: input.payload ?? { kind: 'text', textLength: 11 },
    lastError: input.lastError ?? '[redacted]'
  };
}

function captureStream() {
  return {
    output: '',
    write(chunk: string) {
      this.output += chunk;
      return true;
    }
  };
}
