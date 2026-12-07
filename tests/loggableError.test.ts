import pino from 'pino';
import { describe, expect, it } from 'vitest';
import { loggableError } from '../src/platform/logging/errorDetails';
import { logger } from '../src/platform/logging/logger';

describe('loggableError', () => {
  it('keeps a job error readable, unlike a raw Error in pino', () => {
    const detail = loggableError(new Error('server returned error updating app state (regular_low): conflict'));
    expect(detail).toEqual({ name: 'Error', message: 'server returned error updating app state (regular_low): conflict' });
    expect(JSON.parse(JSON.stringify(detail)).message).toContain('regular_low');
  });

  it('limits long messages and handles non-errors', () => {
    expect(loggableError(new Error('x'.repeat(900))).message).toHaveLength(500);
    expect(loggableError('plain failure')).toEqual({ name: 'Error', message: 'plain failure' });
  });

  it('never logs a provider response', () => {
    const detail = loggableError(new Error('Anthropic assistant request failed with 400: {"prompt":"private group text","key":"sk-secret"}'));
    expect(JSON.stringify(detail)).not.toMatch(/private group text|sk-secret/);
    expect(detail.httpStatus).toBe(400);
    expect(JSON.stringify(loggableError(new Error('OpenAI assistant response did not include a valid assistant turn: {"text":"private"}')))).not.toContain('private');
  });

  it('is how the core logger and the plugin loggers made from it write `{ error }`', () => {
    const serialize = (log: pino.Logger) =>
      (log as unknown as Record<symbol, Record<string, (value: unknown) => unknown>>)[pino.symbols.serializersSym]!.error!;
    for (const log of [logger, logger.child({ pluginId: 'official.event-manager' })]) {
      expect(serialize(log)(new Error('The saved native flow presentation is unavailable.')))
        .toEqual({ name: 'Error', message: 'The saved native flow presentation is unavailable.' });
      expect(JSON.stringify(serialize(log)(new Error('Anthropic assistant request failed with 400: {"prompt":"private group text"}'))))
        .not.toContain('private group text');
      // A value that is not an Error is logged as it always was.
      expect(serialize(log)({ code: 'rate-overlimit' })).toEqual({ code: 'rate-overlimit' });
    }
  });
});
