import { EventEmitter } from 'node:events';
import { describe, expect, it, vi } from 'vitest';
import { takeOverStopSignals } from '../src/runtime/accountRuntime/stopSignals';

describe('account runtime stop signals', () => {
  it('runs only the drain on SIGTERM and SIGINT, also when the signal repeats', () => {
    const target = new EventEmitter();
    // What Prisma's binary engine registers when the client is constructed: kill the query engine.
    const killQueryEngine = vi.fn();
    target.once('SIGTERM', killQueryEngine);
    target.once('SIGINT', killQueryEngine);
    const shutdown = vi.fn();

    takeOverStopSignals(shutdown, target);
    target.emit('SIGTERM');
    target.emit('SIGTERM');
    target.emit('SIGINT');

    expect(killQueryEngine).not.toHaveBeenCalled();
    expect(shutdown).toHaveBeenCalledTimes(3);
    expect(target.listenerCount('SIGTERM')).toBe(1);
    expect(target.listenerCount('SIGINT')).toBe(1);
  });
});
