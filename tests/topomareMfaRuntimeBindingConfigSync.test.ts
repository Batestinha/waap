import {
  chmodSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  writeFileSync
} from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { ConfigRestartRequirement, type PrismaClient } from '@prisma/client';
import {
  applyTopomareMfaRuntimeBindingConfigPlan,
  createTopomareMfaRuntimeBindingConfigPlan,
  readPrivatePlan,
  rollbackTopomareMfaRuntimeBindingConfigPlan,
  writePrivatePlan,
  type MfaRuntimeBindingConfigValues,
  type RuntimeIdentity
} from '../src/tools/syncTopomareMfaRuntimeBindingConfig';
import type { TopomareMfaRuntimeReadiness } from '../src/platform/integrations/topomareMfaWhatsapp/releaseReceipt';

const IDENTITY: RuntimeIdentity = {
  runtimeBindingId: 'private-runtime-binding',
  whatsAppAccountId: 'private-account',
  whatsAppSessionId: 'private-session'
};

const DESIRED: MfaRuntimeBindingConfigValues = {
  TOPOMARE_MFA_WHATSAPP_CONFIG_GID: 1002,
  TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '/run/wabp-topomare-mfa/bearer-token',
  TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE: '/run/wabp-topomare-mfa/fingerprint-key',
  TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE: '/run/wabp-topomare-mfa/runtime-release-receipt.json',
  TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5,
  TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT: 60,
  TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS: 600,
  TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS: 2500
};

const RELEASE_EVIDENCE: TopomareMfaRuntimeReadiness = {
  schemaVersion: 1,
  kind: 'topomare-external-runtime-readiness',
  component: 'wabp-mfa-sender',
  releaseReceiptSha256: '1'.repeat(64),
  artifactSha256: '2'.repeat(64),
  configurationSha256: '3'.repeat(64),
  componentEvidenceSha256: '4'.repeat(64)
};

const PLAN_TIME = new Date('2026-08-22T10:00:00.000Z');

describe('Topomare MFA runtime-binding config sync', () => {
  it('merges exactly the eight reviewed keys, audits without values or raw identities, and replays safely', async () => {
    const fixture = fakeDb({
      configJson: {
        UNRELATED: 'preserved',
        TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
        TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: ''
      },
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);

    const first = await applyTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      desired: DESIRED,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });

    expect(first.outcome).toBe('changed');
    expect(fixture.state.row?.configJson.UNRELATED).toBe('preserved');
    expect(pickMfaValues(fixture.state.row?.configJson ?? {})).toEqual(DESIRED);
    expect(fixture.state.row).toMatchObject({
      restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
      importedFromEnvAt: PLAN_TIME
    });
    expect(fixture.state.audits).toHaveLength(1);
    const publicAndAudit = JSON.stringify({ first, audits: fixture.state.audits });
    for (const forbidden of [
      ...Object.values(IDENTITY),
      DESIRED.TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE,
      DESIRED.TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE,
      DESIRED.TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE
    ]) {
      expect(publicAndAudit).not.toContain(String(forbidden));
    }

    const replay = await applyTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      desired: DESIRED,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });
    expect(replay.outcome).toBe('already_applied');
    expect(fixture.state.audits).toHaveLength(1);
  });

  it('restores exact absent-versus-blank states and makes rollback replay-safe', async () => {
    const before = {
      UNRELATED: { nested: true },
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: '',
      TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE: '',
      TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT: 5
    };
    const fixture = fakeDb({
      configJson: before,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: new Date('2026-08-20T00:00:00.000Z')
    });
    const plan = await createPlan(fixture.db);
    await applyPlan(fixture.db, plan);

    const first = await rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });
    expect(first.outcome).toBe('restored');
    expect(fixture.state.row?.configJson).toEqual(before);
    expect(fixture.state.row).toMatchObject({
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: new Date('2026-08-20T00:00:00.000Z')
    });

    const replay = await rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });
    expect(replay.outcome).toBe('already_rolled_back');
    await expect(applyPlan(fixture.db, plan)).rejects.toThrow('already rolled back');
  });

  it('never re-applies a rolled-back plan when the before and after states are identical', async () => {
    const fixture = fakeDb({
      configJson: { ...DESIRED },
      restartRequirement: ConfigRestartRequirement.RUNTIME_RESTART,
      importedFromEnvAt: PLAN_TIME
    });
    const plan = await createPlan(fixture.db);
    await applyPlan(fixture.db, plan);
    await rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });

    await expect(applyPlan(fixture.db, plan)).rejects.toThrow('already rolled back');
    expect(fixture.state.audits).toHaveLength(2);
  });

  it('refuses stale unrelated configuration and runtime identity changes', async () => {
    const fixture = fakeDb({
      configJson: { UNRELATED: 'before' },
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);
    if (fixture.state.row) fixture.state.row.configJson.UNRELATED = 'after-plan';

    await expect(applyPlan(fixture.db, plan)).rejects.toThrow('changed after');
    await expect(createTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: { ...IDENTITY, whatsAppSessionId: 'another-session' },
      desired: DESIRED,
      releaseEvidence: RELEASE_EVIDENCE,
      now: PLAN_TIME
    })).rejects.toThrow('does not match');
  });

  it('requires every mutation to retain the exact plan-bound release evidence', async () => {
    const fixture = fakeDb({
      configJson: {},
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);

    await expect(applyTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      desired: DESIRED,
      releaseEvidence: {
        ...RELEASE_EVIDENCE,
        releaseReceiptSha256: '9'.repeat(64)
      },
      plan,
      expectedPlanSha256: plan.planSha256
    })).rejects.toThrow('release evidence');
    expect(fixture.state.row?.configJson).toEqual({});

    await applyPlan(fixture.db, plan);
    await expect(rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: {
        ...RELEASE_EVIDENCE,
        releaseReceiptSha256: '9'.repeat(64)
      },
      plan,
      expectedPlanSha256: plan.planSha256
    })).rejects.toThrow('release evidence');
    expect(pickMfaValues(fixture.state.row?.configJson ?? {})).toEqual(DESIRED);
  });

  it('does not accept a replay unless the audit is an exact value-free plan audit', async () => {
    const fixture = fakeDb({
      configJson: {},
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);
    await applyPlan(fixture.db, plan);
    const audit = fixture.state.audits[0];
    if (!audit) throw new Error('missing test audit');
    audit.metadataJson.afterConfigSha256 = 'f'.repeat(64);

    await expect(applyPlan(fixture.db, plan)).rejects.toThrow('changed after');
    await expect(rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    })).rejects.toThrow('no longer matches');
  });

  it('never reuses an applied plan after an out-of-band exact prior-state restoration', async () => {
    const prior = {
      UNRELATED: 'preserved',
      TOPOMARE_MFA_WHATSAPP_CONFIG_GID: ''
    };
    const fixture = fakeDb({
      configJson: prior,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);
    await applyPlan(fixture.db, plan);
    if (!fixture.state.row) throw new Error('missing test config row');
    fixture.state.row = {
      configJson: structuredClone(prior),
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    };

    await expect(applyPlan(fixture.db, plan)).rejects.toThrow(
      'already applied and its state later changed'
    );
    expect(fixture.state.audits).toHaveLength(1);
    expect(fixture.state.row.configJson).toEqual(prior);
  });

  it('restores an originally absent RuntimeBindingConfig row as absent', async () => {
    const fixture = fakeDb(null);
    const plan = await createPlan(fixture.db);
    await applyPlan(fixture.db, plan);
    expect(fixture.state.row).not.toBeNull();

    await rollbackTopomareMfaRuntimeBindingConfigPlan({
      db: fixture.db,
      identity: IDENTITY,
      releaseEvidence: RELEASE_EVIDENCE,
      plan,
      expectedPlanSha256: plan.planSha256
    });
    expect(fixture.state.row).toBeNull();
  });

  it('rolls back the config mutation when the value-free audit write fails', async () => {
    const before = { UNRELATED: 'preserved' };
    const fixture = fakeDb({
      configJson: before,
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    }, { failAudit: true });
    const plan = await createPlan(fixture.db);

    await expect(applyPlan(fixture.db, plan)).rejects.toThrow('audit unavailable');
    expect(fixture.state.row?.configJson).toEqual(before);
    expect(fixture.state.audits).toHaveLength(0);
  });

  it('round-trips a canonical private plan and never removes a pre-existing O_EXCL target', async () => {
    const fixture = fakeDb({
      configJson: {},
      restartRequirement: ConfigRestartRequirement.NO_RESTART,
      importedFromEnvAt: null
    });
    const plan = await createPlan(fixture.db);
    const directory = mkdtempSync(path.join(tmpdir(), 'wabp-mfa-runtime-config-'));
    chmodSync(directory, 0o700);
    const planFile = path.join(directory, 'approved-plan.json');
    try {
      writePrivatePlan(planFile, plan);
      expect(readPrivatePlan(planFile)).toEqual(plan);

      const occupied = path.join(directory, 'occupied-plan.json');
      writeFileSync(occupied, 'preserve-me', { mode: 0o400 });
      expect(() => writePrivatePlan(occupied, plan)).toThrow();
      expect(readFileSync(occupied, 'utf8')).toBe('preserve-me');
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

async function createPlan(db: PrismaClient) {
  return createTopomareMfaRuntimeBindingConfigPlan({
    db,
    identity: IDENTITY,
    desired: DESIRED,
    releaseEvidence: RELEASE_EVIDENCE,
    now: PLAN_TIME
  });
}

async function applyPlan(
  db: PrismaClient,
  plan: Awaited<ReturnType<typeof createPlan>>
) {
  return applyTopomareMfaRuntimeBindingConfigPlan({
    db,
    identity: IDENTITY,
    desired: DESIRED,
    releaseEvidence: RELEASE_EVIDENCE,
    plan,
    expectedPlanSha256: plan.planSha256
  });
}

function pickMfaValues(config: Record<string, unknown>): Record<string, unknown> {
  return Object.fromEntries(Object.entries(config).filter(([key]) => key.startsWith('TOPOMARE_MFA_WHATSAPP_')));
}

interface FakeConfigRow {
  configJson: Record<string, unknown>;
  restartRequirement: ConfigRestartRequirement;
  importedFromEnvAt: Date | null;
}

interface FakeAudit {
  id: string;
  action: string;
  targetJson: Record<string, unknown>;
  metadataJson: Record<string, unknown>;
}

function fakeDb(initialRow: FakeConfigRow | null, options: { failAudit?: boolean } = {}) {
  const state: { row: FakeConfigRow | null; audits: FakeAudit[] } = {
    row: cloneRow(initialRow),
    audits: []
  };

  const delegates = (target: typeof state) => ({
    runtimeBinding: {
      findUnique: async () => ({
        whatsAppAccountId: IDENTITY.whatsAppAccountId,
        whatsAppSessionId: IDENTITY.whatsAppSessionId
      })
    },
    runtimeBindingConfig: {
      findUnique: async () => target.row ? cloneRow(target.row) : null,
      update: async (input: { data: Partial<FakeConfigRow> }) => {
        if (!target.row) throw new Error('missing row');
        target.row = applyRowData(target.row, input.data);
        return cloneRow(target.row);
      },
      create: async (input: { data: FakeConfigRow }) => {
        target.row = applyRowData(null, input.data);
        return cloneRow(target.row);
      },
      delete: async () => {
        if (!target.row) throw new Error('missing row');
        const previous = target.row;
        target.row = null;
        return cloneRow(previous);
      }
    },
    auditLog: {
      create: async (input: { data: Omit<FakeAudit, 'id'> }) => {
        if (options.failAudit) throw new Error('audit unavailable');
        const row = { id: `audit-${target.audits.length + 1}`, ...structuredClone(input.data) };
        target.audits.push(row);
        return row;
      },
      findMany: async (input: { where: { action: string; AND: Array<Record<string, { path: string[]; equals: string }>> } }) => {
        const expectedTarget = input.where.AND[0]?.targetJson?.equals;
        const expectedPlan = input.where.AND[1]?.metadataJson?.equals;
        return target.audits.filter((audit) =>
          audit.action === input.where.action
          && audit.targetJson.bindingIdentitySha256 === expectedTarget
          && audit.metadataJson.planSha256 === expectedPlan
        ).map((audit) => ({
          targetJson: structuredClone(audit.targetJson),
          metadataJson: structuredClone(audit.metadataJson)
        }));
      }
    },
    $queryRaw: async () => [{ locked: true }]
  });

  const db = {
    ...delegates(state),
    $transaction: async <T>(operation: (transaction: unknown) => Promise<T>) => {
      const draft = {
        row: cloneRow(state.row),
        audits: structuredClone(state.audits)
      };
      const result = await operation(delegates(draft));
      state.row = draft.row;
      state.audits = draft.audits;
      return result;
    }
  } as unknown as PrismaClient;
  return { db, state };
}

function cloneRow(row: FakeConfigRow | null): FakeConfigRow | null {
  if (!row) return null;
  return {
    configJson: structuredClone(row.configJson),
    restartRequirement: row.restartRequirement,
    importedFromEnvAt: row.importedFromEnvAt ? new Date(row.importedFromEnvAt) : null
  };
}

function applyRowData(current: FakeConfigRow | null, data: Partial<FakeConfigRow>): FakeConfigRow {
  return {
    configJson: structuredClone(data.configJson ?? current?.configJson ?? {}),
    restartRequirement: data.restartRequirement ?? current?.restartRequirement ?? ConfigRestartRequirement.NO_RESTART,
    importedFromEnvAt: data.importedFromEnvAt === undefined
      ? current?.importedFromEnvAt ?? null
      : data.importedFromEnvAt === null ? null : new Date(data.importedFromEnvAt)
  };
}
