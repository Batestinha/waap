import { afterEach, describe, expect, it, vi } from 'vitest';
import { WhatsAppWebCompatibilityMonitor } from '../src/platform/webCompatibility/monitor';
import { TARGET_KEY } from '../src/platform/webCompatibility/report';
import { LEASE_KEY } from '../src/platform/webCompatibility/runtime';

afterEach(() => {
  vi.useRealTimers();
});

function settings(initial: Record<string, unknown>) {
  const rows = new Map<string, unknown>(Object.entries(initial));
  const botSetting = {
    findUnique: vi.fn(async ({ where }: { where: { key: string } }) =>
      rows.has(where.key) ? { key: where.key, valueJson: rows.get(where.key) } : null),
    upsert: vi.fn(async ({ where, create, update }: { where: { key: string }; create: { valueJson: unknown }; update: { valueJson: unknown } }) => {
      rows.set(where.key, rows.has(where.key) ? update.valueJson : create.valueJson);
    }),
    deleteMany: vi.fn(async ({ where }: { where: { key: string; valueJson: { path: string[]; equals: string } } }) => {
      const value = rows.get(where.key) as { owner?: string } | undefined;
      if (value?.owner !== where.valueJson.equals) return { count: 0 };
      rows.delete(where.key);
      return { count: 1 };
    })
  };
  const db: Record<string, unknown> = { botSetting, $executeRaw: vi.fn(async () => 1) };
  db.$transaction = async (run: (tx: unknown) => Promise<unknown>) => run(db);
  return { db, rows };
}

describe('WhatsApp Web compatibility monitor lease', () => {
  it('releases its lease when the console stops while a designated runtime is still being prepared', async () => {
    vi.useFakeTimers();
    const { db, rows } = settings({
      [TARGET_KEY]: [{ sessionId: 'wa-test', label: 'Test account', designated: true, groupName: 'Teste Solo A' }]
    });
    let started!: () => void;
    const preparing = new Promise<void>((resolve) => { started = resolve; });
    // A lifecycle operation that outlives the console's stop grace period.
    const runtimes = {
      prepareCompatibilityRuntime: vi.fn(async () => { started(); await new Promise(() => undefined); }),
      restoreCompatibilityRuntime: vi.fn(async () => undefined)
    };
    const monitor = new WhatsAppWebCompatibilityMonitor(db as never, {
      probes: vi.fn(), viewport: vi.fn(), published: vi.fn(async () => '2.3000.1'), suites: vi.fn(async () => [])
    } as never, runtimes);

    monitor.start();
    await vi.advanceTimersByTimeAsync(60_000);
    await preparing;
    expect(rows.get(LEASE_KEY)).toMatchObject({ owner: expect.any(String), until: expect.any(Number) });

    const stopping = monitor.stop();
    await vi.advanceTimersByTimeAsync(10_000);
    await stopping;

    // The replacement console can claim the next check at once instead of waiting out the lifecycle budget.
    expect(rows.has(LEASE_KEY)).toBe(false);
    expect(runtimes.prepareCompatibilityRuntime).toHaveBeenCalledWith('wa-test', expect.any(String), expect.any(AbortSignal));
  });
});
