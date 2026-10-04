import { describe, expect, it } from 'vitest';
import { assistantErrorDetails, assistantProviderRequestId } from '../src/platform/nlAssistant/diagnostics';
import { parseAssistantConfig } from '../src/platform/nlAssistant/config';

describe('assistant diagnostics and turn budget', () => {
  it('retains the timeout reason and HTTP status without logging provider bodies or arbitrary text', () => {
    expect(assistantErrorDetails(new Error('Assistant model turn timed out')).message).toBe('Assistant model turn timed out');
    expect(assistantErrorDetails(new Error('OpenAI assistant request failed with 429: PRIVATE QUESTION SECRET')))
      .toEqual({ name: 'Error', message: 'Assistant provider returned HTTP 429', httpStatus: 429 });
    expect(JSON.stringify(assistantErrorDetails(new Error('PRIVATE QUESTION SECRET')))).not.toContain('PRIVATE');
    expect(assistantProviderRequestId('req_123')).toBe('req_123');
    expect(assistantProviderRequestId('body\nsecret')).toBeUndefined();
  });
  it('preserves the old default and bounds the configurable budget below the workflow lease', () => {
    expect(parseAssistantConfig({}).model.turnTimeoutSeconds).toBe(45);
    expect(parseAssistantConfig({ model: { turnTimeoutSeconds: 120 } }).model.turnTimeoutSeconds).toBe(120);
    for (const value of [0, 181, 1.5, '120']) expect(() => parseAssistantConfig({ model: { turnTimeoutSeconds: value } })).toThrow();
  });
});
