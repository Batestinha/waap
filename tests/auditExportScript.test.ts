import { readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { describe, expect, it, vi } from 'vitest';
import { parseAuditExportArgs, runAuditExport, type AuditExportService } from '../scripts/audit-export';
import type { AuditEventRecord } from '../src/platform/audit';

describe('audit export script', () => {
  it('rejects invalid flags and unsafe output paths', () => {
    expect(() => parseAuditExportArgs([])).toThrow('Both --since YYYY-MM-DD and --until YYYY-MM-DD are required.');
    expect(() => parseAuditExportArgs(['--since', '2026-06-01', '--until', '2026-06-11', '--format', 'xml'])).toThrow(
      'Unsupported --format value: xml'
    );
    expect(() => parseAuditExportArgs([
      '--since', '2026-06-01',
      '--until', '2026-06-11',
      '--out', './logs/audit.jsonl'
    ])).toThrow('Unsafe audit export path:');
  });

  it('provides a safe default output path under exports', () => {
    const parsed = parseAuditExportArgs(['--since', '2026-06-01', '--until', '2026-06-11']);
    expect(parsed.outPath).toContain(`${path.sep}exports${path.sep}audit${path.sep}`);
    expect(parsed.outPath.endsWith('.jsonl')).toBe(true);
  });

  it('writes redacted jsonl output and reports a concise summary', async () => {
    const tempRoot = await rmSafe(path.join(os.tmpdir(), `audit-export-${Date.now()}`));
    const outPath = path.join(tempRoot, 'audit.jsonl');
    const stdout = captureStdout();

    const service: AuditExportService = {
      exportAuditEvents: vi.fn(async (_input, onEvent) => {
        await onEvent(event({
          targetJson: { apiKey: 'secret-value' },
          metadataJson: { session: 'cookie-data' }
        }));
        return 1;
      })
    };

    await expect(runAuditExport({
      argv: ['--since', '2026-06-01', '--until', '2026-06-11', '--out', outPath],
      service,
      stdout,
      root: tempRoot,
      cwd: tempRoot
    })).resolves.toMatchObject({
      rows: 1,
      outPath,
      format: 'jsonl'
    });

    const file = await readFile(outPath, 'utf8');
    expect(file).toContain('"apiKey":"[redacted]"');
    expect(file).toContain('"session":"[redacted]"');
    expect(file).not.toContain('secret-value');
    expect(stdout.output).toContain('"rows": 1');
    expect(stdout.output).toContain('"redacted": true');
  });

  it('writes csv output when requested', async () => {
    const tempRoot = await rmSafe(path.join(os.tmpdir(), `audit-export-csv-${Date.now()}`));
    const outPath = path.join(tempRoot, 'audit.csv');

    const service: AuditExportService = {
      exportAuditEvents: vi.fn(async (_input, onEvent) => {
        await onEvent(event());
        return 1;
      })
    };

    await runAuditExport({
      argv: ['--since', '2026-06-01', '--until', '2026-06-11', '--out', outPath, '--format', 'csv'],
      service,
      root: tempRoot,
      cwd: tempRoot,
      stdout: captureStdout()
    });

    const file = await readFile(outPath, 'utf8');
    expect(file.split('\n')[0]).toContain('id,createdAt,action');
    expect(file).toContain('"audit-1"');
  });
});

function event(input: Partial<AuditEventRecord> = {}): AuditEventRecord {
  return {
    id: input.id ?? 'audit-1',
    createdAt: input.createdAt ?? new Date('2026-06-11T00:00:00.000Z'),
    action: input.action ?? 'audit.read',
    actorWid: input.actorWid ?? 'owner@c.us',
    actorDisplayName: input.actorDisplayName ?? 'Owner',
    scopeId: input.scopeId ?? 'scope-1',
    scopeName: input.scopeName ?? 'Ops',
    groupId: input.groupId ?? 'group-1',
    groupChatId: input.groupChatId ?? '120363000000000000@g.us',
    groupDisplayName: input.groupDisplayName ?? 'Ops Group',
    targetJson: input.targetJson ?? { token: 'secret' },
    metadataJson: input.metadataJson ?? { outcome: 'allowed' }
  };
}

function captureStdout() {
  return {
    output: '',
    write(chunk: string) {
      this.output += chunk;
      return true;
    }
  };
}

async function rmSafe(target: string): Promise<string> {
  await rm(target, { recursive: true, force: true });
  return target;
}
