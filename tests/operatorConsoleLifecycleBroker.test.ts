import { describe, expect, it } from 'vitest';
import {
  UnixLifecycleBrokerClient,
  validateLifecycleBrokerResponse
} from '../src/platform/operatorConsole/lifecycleBrokerClient';

const digest = `sha256:${'a'.repeat(64)}`;
const request = {
  schemaVersion: 'topomare.wabp.lifecycle.v1' as const,
  action: 'start' as const,
  runtimeBindingId: 'binding-123',
  requestId: 'request-123',
  expectedReleaseDigest: digest
};

describe('waap lifecycle broker client', () => {
  it('requires the canonical socket and exact coordinated release digest', () => {
    expect(() => new UnixLifecycleBrokerClient('/tmp/docker.sock', digest)).toThrow('must be /run/topomare/wabp/lifecycle.sock');
    expect(() => new UnixLifecycleBrokerClient('/run/topomare/wabp/lifecycle.sock', 'latest')).toThrow('release digest is invalid');
  });

  it('rejects uncorrelated, oversized, or extended responses', () => {
    const response = {
      schemaVersion: 'topomare.wabp.lifecycle-result.v1',
      action: 'start',
      runtimeBindingId: 'binding-123',
      requestId: 'request-123',
      status: 'succeeded',
      exitCode: 0,
      output: 'started'
    };
    expect(validateLifecycleBrokerResponse(response, request)).toEqual(response);
    expect(() => validateLifecycleBrokerResponse({ ...response, command: 'id' }, request)).toThrow('unexpected fields');
    expect(() => validateLifecycleBrokerResponse({ ...response, requestId: 'other-request' }, request)).toThrow('correlation');
    expect(validateLifecycleBrokerResponse({ ...response, output: '"'.repeat(16 * 1024) }, request).status).toBe('succeeded');
    expect(() => validateLifecycleBrokerResponse({ ...response, output: 'x'.repeat(16 * 1024 + 1) }, request)).toThrow('bounds');
    expect(() => validateLifecycleBrokerResponse({ ...response, exitCode: null }, request)).toThrow('bounds');
    expect(() => validateLifecycleBrokerResponse({ ...response, status: 'failed', exitCode: 0 }, request)).toThrow('bounds');
    expect(validateLifecycleBrokerResponse({ ...response, status: 'failed', exitCode: null }, request).status).toBe('failed');
  });
});
