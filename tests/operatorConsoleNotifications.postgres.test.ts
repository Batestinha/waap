import { compatibilityIncidents, emptyReport } from '../src/platform/webCompatibility/report';
import { PrismaClient } from '@prisma/client';
import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { NOTIFICATION_PREFERENCES_KEY, NOTIFICATION_STATE_KEY, OperatorConsoleNotificationCenterService } from '../src/platform/operatorConsole/notificationCenterService';
import type { OperatorNotificationSnapshot } from '../src/platform/operatorConsole/overviewService';
import type { OperatorConsoleOverviewIncident } from '../src/platform/operatorConsole/types';
import { migrateVaultSecrets } from '../scripts/migrate-vault-secrets';
import { SecretStore } from '../src/platform/security/secretStore';

const url = process.env.NOTIFICATIONS_TEST_DATABASE_URL;
if (url && new URL(url).pathname !== '/console_cleanup_test') throw new Error('Notification integration tests require the isolated console_cleanup_test database.');
const db = new PrismaClient({ datasources: { db: { url: url ?? 'postgresql://unused:unused@127.0.0.1:1/console_cleanup_test' } } });
let now: Date;
let current: OperatorNotificationSnapshot;
const snapshot = vi.fn(async () => structuredClone(current));
function service() { return new OperatorConsoleNotificationCenterService({ db, now: () => now, snapshot, accountRuntimes: {} as never, operations: {} as never }); }
let center: ReturnType<typeof service>;
const incident = (id: string, severity: OperatorConsoleOverviewIncident['severity'] = 'critical'): OperatorConsoleOverviewIncident => ({
  id, severity, domain: 'plugins', title: 'Plugin needs attention', detail: 'Initial detail', primaryLabel: 'Weather', referenceId: id, actions: []
});
async function tick(ms = 30_000) { now = new Date(now.getTime() + ms); await center.collect(); }
async function audit(id: string, action = 'plugin.hook.failed', offset = 1) {
  await db.auditLog.create({ data: { id, action, createdAt: new Date(now.getTime() + offset), targetJson: { pluginId: 'weather', displayName: 'Weather' } } });
}

describe.skipIf(!url)('persisted operator notifications', () => {
  beforeEach(async () => {
    await db.operatorConsoleNotification.deleteMany();
    await db.auditLog.deleteMany();
    await db.botSetting.deleteMany({ where: { key: { in: [
      NOTIFICATION_PREFERENCES_KEY, NOTIFICATION_STATE_KEY, 'local', 'vault', 'a', 'b'
    ] } } });
    now = new Date('2030-01-01T12:00:00Z');
    current = { incidents: [], completeDomains: ['database', 'runtime', 'whatsapp', 'plugins'], stoppedByOperator: [], startedByOperator: [] };
    snapshot.mockClear(); center = service(); await center.collect();
  });
  afterAll(() => db.$disconnect());

  it('shows each failed Web compatibility check once and resolves it after recovery', async () => {
    const report = emptyReport();
    report.checkedAt = now.getTime();
    report.issues = { 'suite:compact layout': 'Phone chat list failed on build 2.3000.101.' };
    current.incidents = compatibilityIncidents(report, now.getTime());
    await tick(); await tick(); await tick();
    const first = (await center.list()).notifications[0]!;
    expect(first.category).toBe('whatsapp-problems');
    expect(first.title).toContain('compact layout');
    expect(first.readAt).toBeNull();
    await center.updateNotification(first.id, { read: true });
    await tick();
    expect((await center.list()).notifications).toHaveLength(1);
    expect((await center.summary()).unread).toBe(0);
    report.issues = {};
    current.incidents = compatibilityIncidents(report, now.getTime());
    await tick(); await tick(); await tick();
    expect((await center.list({ status: 'resolved' })).notifications[0]?.id).toBe(first.id);
  });

  it('keeps reads side-effect free and acknowledgements stable through changing text and polling', async () => {
    current.incidents = [incident('plugin-a')]; await tick();
    const first = (await center.list()).notifications[0]!;
    await center.updateNotification(first.id, { read: true });
    const scans = snapshot.mock.calls.length;
    await Promise.all([center.summary(), center.list(), center.summary()]);
    expect(snapshot).toHaveBeenCalledTimes(scans);
    current.incidents[0]!.detail = 'Different text and counters'; await tick();
    const next = (await center.list()).notifications[0]!;
    expect(next.id).toBe(first.id); expect(next.readAt).not.toBeNull();
    expect(next.occurredAt).toBe(first.occurredAt); expect(next.occurrenceCount).toBe(1);
    await center.updateNotification(first.id, { dismissed: true }); await tick();
    expect((await center.summary()).unread).toBe(0);
  });

  it('debounces warnings, confirms recovery, and announces a real recurrence once', async () => {
    current.incidents = [incident('plugin-a', 'warning')]; await tick(); await tick();
    expect((await center.summary()).active).toBe(0);
    await tick(); const first = (await center.list()).notifications[0]!;
    await center.updateNotification(first.id, { dismissed: true });
    current.incidents = []; await tick(); await tick();
    expect((await center.list({ status: 'all' })).notifications[0]!.resolvedAt).toBeNull();
    await tick(); expect((await center.list({ status: 'all' })).notifications[0]!.resolvedAt).not.toBeNull();
    current.incidents = [incident('plugin-a', 'warning')]; await tick(); await tick(); await tick();
    const recurring = (await center.list()).notifications[0]!;
    expect(recurring.id).toBe(first.id); expect(recurring.readAt).toBeNull(); expect(recurring.dismissedAt).toBeNull(); expect(recurring.occurrenceCount).toBe(2);
  });

  it('announces escalation but never resolves an incident because a source failed', async () => {
    current.incidents = [incident('plugin-a', 'warning')]; await tick(); await tick(); await tick();
    const first = (await center.list()).notifications[0]!; await center.updateNotification(first.id, { read: true });
    current.incidents[0]!.severity = 'critical'; await tick(); expect((await center.summary()).unread).toBe(1);
    current.incidents = []; current.completeDomains = ['database', 'runtime', 'whatsapp']; await tick(300_000); await tick();
    expect((await center.summary()).active).toBe(1); expect((await center.summary()).collection?.stale).toBe(true);
  });

  it('requires continuous warning observations and recognizes failures after a quiet collector gap', async () => {
    current.incidents = [incident('flapping', 'warning')]; await tick();
    current.incidents = []; await tick();
    current.incidents = [incident('flapping', 'warning')]; await tick(); await tick();
    expect((await center.summary()).active).toBe(0);
    await tick(); expect((await center.summary()).active).toBe(1);
    await audit('first'); await tick();
    const problem = (await center.list()).notifications.find((row) => row.sourceKind === 'audit.problem.v2')!;
    await center.updateNotification(problem.id, { dismissed: true });
    now = new Date(now.getTime() + 16 * 60_000);
    await audit('after-gap'); await tick();
    expect((await center.list()).notifications.find((row) => row.id === problem.id)?.readAt).toBeNull();
  });

  it('handles more than 12 incidents and paginates equal timestamps without skips', async () => {
    current.incidents = Array.from({ length: 71 }, (_, index) => incident(`plugin-${index}`)); await tick();
    const first = await center.list({ limit: 30 });
    const second = await center.list({ limit: 30, cursor: first.nextCursor });
    const third = await center.list({ limit: 30, cursor: second.nextCursor });
    expect(new Set([...first.notifications, ...second.notifications, ...third.notifications].map((row) => row.id)).size).toBe(71);
    expect(third.nextCursor).toBeNull(); expect(first.summary.active).toBe(71);
  });

  it('groups a 1001-event burst across batches and resumes the cursor after restart', async () => {
    await db.auditLog.createMany({ data: Array.from({ length: 1001 }, (_, index) => ({ id: `event-${String(index).padStart(5, '0')}`,
      action: 'plugin.hook.failed', createdAt: new Date(now.getTime() + 1), targetJson: { pluginId: 'weather' } })) });
    await tick(); center = service(); await tick(); await tick();
    const rows = (await center.list()).notifications;
    expect(rows).toHaveLength(1); expect(rows[0]!.occurrenceCount).toBe(1001);
    await center.updateNotification(rows[0]!.id, { dismissed: true });
    await audit('repeat'); await tick(); expect((await center.summary()).unread).toBe(0);
    await tick(15 * 60_000); await audit('recurrence'); await tick();
    expect((await center.summary()).unread).toBe(1);
  }, 30_000);

  it('persists category preferences and does not replay disabled audit activity', async () => {
    await audit('save', 'operator_console.runtime_setting.update'); await audit('access', 'permission.granted'); await tick();
    expect((await center.list()).notifications.map((row) => row.category)).toEqual(['security-changes']);
    await center.updatePreferences({ categories: { 'routine-activity': true, 'security-changes': false } });
    center = service(); await tick(); expect((await center.summary()).unread).toBe(0);
    await audit('new-save', 'operator_console.runtime_setting.update'); await tick();
    expect((await center.list()).notifications).toHaveLength(1);
    expect((await center.list()).notifications[0]!.occurrenceCount).toBe(1);
    expect((await center.preferences()).categories.find((category) => category.id === 'routine-activity')!.enabled).toBe(true);
  });

  it('groups security changes, preserves acknowledgements within the group, and separates later windows', async () => {
    await audit('access-1', 'permission.granted'); await tick();
    const first = (await center.list()).notifications[0]!; await center.updateNotification(first.id, { read: true });
    await audit('access-2', 'permission.granted'); await tick(); expect((await center.summary()).unread).toBe(0);
    expect((await center.list()).notifications[0]!.occurrenceCount).toBe(2);
    await tick(5 * 60_000); await audit('access-3', 'permission.granted'); await tick(); expect((await center.summary()).unread).toBe(1);
  });

  it('remembers deliberate stops across restarts and creates an update notice per version', async () => {
    current.stoppedByOperator = ['bot-a']; current.incidents = [{ ...incident('runtime-stopped-bot-a', 'warning'), domain: 'runtime' }];
    await tick(); center = service(); current.stoppedByOperator = []; await tick(); await tick(); expect((await center.summary()).active).toBe(0);
    current.incidents = [incident('plugin-update:weather:2', 'info')]; await tick();
    const first = (await center.list()).notifications[0]!; await center.updateNotification(first.id, { read: true }); await tick();
    current.incidents = [incident('plugin-update:weather:3', 'info')]; await tick(); expect((await center.summary()).unread).toBe(1);
  });

  it('coalesces concurrent collectors and preserves state after collection errors', async () => {
    current.incidents = [incident('plugin-a')]; now = new Date(now.getTime() + 30_000);
    const scans = snapshot.mock.calls.length; await Promise.all([center.collect(), center.collect(), center.collect()]);
    expect(snapshot).toHaveBeenCalledTimes(scans + 1); expect((await center.summary()).active).toBe(1);
    snapshot.mockRejectedValueOnce(new Error('source unreachable')); now = new Date(now.getTime() + 30_000);
    await expect(center.collect()).rejects.toThrow('source unreachable'); expect((await center.summary()).active).toBe(1);
  });

  it('migrates Vault credentials atomically, preserves local ciphertext, and is idempotent', async () => {
    const env = { SECRET_ENCRYPTION_KEY: 'test-key-preserved-across-release', VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: 'test-only' };
    const local = new SecretStore(env); const old = local.encryptSecret('existing');
    await db.botSetting.createMany({ data: [{ key: 'local', valueJson: { encryptedSecretRef: old } }, { key: 'vault', valueJson: { encryptedSecretRef: 'vault:v1:example:vault:v1:ciphertext' } }] });
    const fetchMock = vi.fn(async () => new Response(JSON.stringify({ data: { plaintext: Buffer.from('migrated').toString('base64') } })));
    expect(await migrateVaultSecrets(db, env, fetchMock)).toBe(1);
    expect((await db.botSetting.findUnique({ where: { key: 'local' } }))!.valueJson).toEqual({ encryptedSecretRef: old });
    const ref = (await db.botSetting.findUnique({ where: { key: 'vault' } }))!.valueJson as { encryptedSecretRef: string };
    expect(local.decryptSecret(ref.encryptedSecretRef)).toBe('migrated');
    expect(await migrateVaultSecrets(db, env, fetchMock)).toBe(0); expect(fetchMock).toHaveBeenCalledTimes(1);
  });

  it('leaves every credential unchanged if one Vault decryption fails', async () => {
    const values = [{ key: 'a', valueJson: { encryptedSecretRef: 'vault:v1:key:vault:v1:a' } }, { key: 'b', valueJson: { encryptedSecretRef: 'vault:v1:key:vault:v1:b' } }];
    await db.botSetting.createMany({ data: values });
    const fetchMock = vi.fn().mockResolvedValueOnce(new Response(JSON.stringify({ data: { plaintext: 'c2VjcmV0' } }))).mockResolvedValueOnce(new Response('', { status: 503 }));
    await expect(migrateVaultSecrets(db, { SECRET_ENCRYPTION_KEY: 'test-key-preserved-across-release', VAULT_ADDR: 'https://vault.example.test', VAULT_TOKEN: 'test-only' }, fetchMock)).rejects.toThrow('503');
    expect(await db.botSetting.findMany({ where: { key: { in: ['a', 'b'] } }, select: { key: true, valueJson: true }, orderBy: { key: 'asc' } })).toEqual(values);
  });
});
