import { describe, expect, it, vi } from 'vitest';
import { parseOutboxStatusArgs, runOutboxStatus, type OutboxStatusService } from '../scripts/outbox-status';

describe('outbox status script', () => {
  it('rejects invalid flags, status values, and limits', () => {
    expect(() => parseOutboxStatusArgs(['--bogus'])).toThrow('Unknown argument: --bogus');
    expect(() => parseOutboxStatusArgs(['--status', 'broken'])).toThrow(
      'Invalid --status value: broken. Use PENDING|RETRYING|SENT|FAILED.'
    );
    expect(() => parseOutboxStatusArgs(['--limit', '99'])).toThrow(
      'Invalid --limit value. Use an integer between 1 and 25.'
    );
    expect(() => parseOutboxStatusArgs(['--format', 'csv'])).toThrow('Unsupported --format value: csv');
  });

  it('prints bounded table output by default and reports a redacted summary', async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const service: OutboxStatusService = {
      listOutbox: vi.fn(async () => [{
        id: 'outbox-1',
        chatId: '120363000000000000@g.us',
        groupDisplayName: 'Ops Group',
        status: 'FAILED',
        attempts: 2,
        createdAt: new Date('2026-06-11T00:00:00.000Z'),
        sentAt: null,
        payload: { kind: 'text', textLength: 11 },
        lastError: '[redacted]'
      }])
    };

    await expect(runOutboxStatus({
      argv: ['--status', 'failed', '--limit', '5'],
      service,
      stdout,
      stderr
    })).resolves.toMatchObject({
      rows: 1,
      status: 'FAILED',
      limit: 5,
      format: 'table'
    });

    expect(service.listOutbox).toHaveBeenCalledWith({ status: 'FAILED', limit: 5 });
    expect(stdout.output).toContain('id status target kind attempts createdAt sentAt error');
    expect(stdout.output).toContain('Ops Group(120363000000000000@g.us)');
    expect(stderr.output).toContain('"redacted": true');
    expect(stderr.output).toContain('"status": "FAILED"');
  });

  it('prints jsonl output when requested', async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const service: OutboxStatusService = {
      listOutbox: vi.fn(async () => [{
        id: 'outbox-2',
        chatId: '120363000000000001@g.us',
        status: 'PENDING',
        attempts: 0,
        createdAt: new Date('2026-06-11T00:00:00.000Z'),
        sentAt: null,
        payload: { kind: 'poll', optionsCount: 3, questionLength: 20 }
      }])
    };

    await runOutboxStatus({
      argv: ['--format', 'jsonl'],
      service,
      stdout,
      stderr
    });

    expect(stdout.output).toContain('"id":"outbox-2"');
    expect(stdout.output).toContain('"kind":"poll"');
    expect(stdout.output).not.toContain('Should stay hidden?');
    expect(stderr.output).toContain('"format": "jsonl"');
  });

  it('handles empty results without mutating anything', async () => {
    const stdout = captureStream();
    const stderr = captureStream();
    const service: OutboxStatusService = {
      listOutbox: vi.fn(async () => [])
    };

    await expect(runOutboxStatus({
      argv: [],
      service,
      stdout,
      stderr
    })).resolves.toMatchObject({
      rows: 0,
      limit: 10,
      format: 'table'
    });

    expect(stdout.output).toContain('No outbox records matched.');
    expect(stderr.output).toContain('"rows": 0');
  });
});

function captureStream() {
  return {
    output: '',
    write(chunk: string) {
      this.output += chunk;
      return true;
    }
  };
}
