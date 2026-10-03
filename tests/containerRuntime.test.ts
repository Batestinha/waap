import { describe, expect, it } from 'vitest';
import { assertContainerRuntime, isContainerRuntime } from '../src/platform/runtime/containerRuntime';

describe('container runtime guard', () => {
  it('accepts the explicit Docker runtime marker', () => {
    expect(isContainerRuntime({ env: { WA_BOT_CONTAINER_RUNTIME: 'docker' }, fileExists: () => false })).toBe(true);
  });

  it('accepts container marker files', () => {
    expect(isContainerRuntime({ env: {}, fileExists: (path) => path === '/.dockerenv' })).toBe(true);
  });

  it('rejects host runtime without a container marker', () => {
    expect(isContainerRuntime({ env: {}, fileExists: () => false })).toBe(false);
    expect(() =>
      assertContainerRuntime('Bot instance runtime', 'docker compose up bot', { env: {}, fileExists: () => false })
    ).toThrow('Bot instance runtime must run in the Docker container runtime. Use `docker compose up bot` from the host.');
  });
});
