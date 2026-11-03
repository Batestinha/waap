import { describe, expect, it } from 'vitest';
import { loggableError } from '../src/platform/logging/errorDetails';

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
});
