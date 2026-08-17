import { readFile } from 'node:fs/promises';
import {
  buildWabpIdentitySourceSnapshot,
  createPiwigoJoinToken,
  exportWabpIdentitySourceSnapshot,
  PIWIGO_JOIN_TOKEN_DOMAIN,
  WabpIdentitySourceSnapshotError,
  type WabpCanonicalJid,
  type WabpIdentitySourceRows,
  type WabpIdentitySourceSnapshotReadAdapter
} from '../src/wabp-source-snapshot.js';
import { canonicalizeWabpPrivateUserJidV1 } from
  '../src/wabp-private-user-jid-canonicalizer.js';

const identityOne = 'cm4waidentity0001abcdefghij';
const identityTwo = 'cm4waidentity0002abcdefghij';
const identityThree = 'cm4waidentity0003abcdefghij';
const rootScope = 'cm4scope0001abcdefghijklmno';
const childScope = 'cm4scope0002abcdefghijklmno';
const otherScope = 'cm4scope0003abcdefghijklmno';
const rawPhoneJid = '351000000001@c.us';
const rawLidJid = '987654321@lid';
const hmacKey = Buffer.alloc(32, 0x11);
const providerNamespace = 'wabp-production-eu-west';
const captureEpochSha256 = '9'.repeat(64);
const fixtureUrl = new URL('./fixtures/wabp-source-snapshot-v1.json', import.meta.url);

const canonicalizeJid: WabpCanonicalJid = canonicalizeWabpPrivateUserJidV1;

export function baseRows(): WabpIdentitySourceRows {
  return {
    identities: [
      { identityId: identityTwo },
      { identityId: identityOne }
    ],
    scopes: [
      {
        scopeId: childScope,
        parentScopeId: rootScope,
        kind: 'SINGLE_GROUP',
        accountId: 'account-alpha'
      },
      {
        scopeId: rootScope,
        parentScopeId: null,
        kind: 'GLOBAL',
        accountId: 'account-alpha'
      }
    ],
    accountOwners: [{ accountId: 'account-alpha', identityId: identityOne }],
    subowners: [{
      accountId: 'account-alpha',
      identityId: identityTwo,
      status: 'ACTIVE'
    }],
    roleAssignments: [{
      identityId: identityTwo,
      scopeId: childScope,
      roleKey: 'scope_editor',
      expiresAt: null,
      revokedAt: null
    }],
    permissionOverrides: [{
      identityId: identityOne,
      scopeId: childScope,
      permissionKey: 'gallery.upload',
      effect: 'DENY',
      expiresAt: '2026-09-01T10:30:00+01:00'
    }],
    piwigoScopeBindings: [
      {
        identityId: identityTwo,
        scopeId: childScope,
        jidAliases: [rawLidJid],
        provenance: [{
          kind: 'ACTIVE_IDENTITY_ACCESS_RECORD',
          plane: 'GROUP_MEMBER',
          sourceKind: 'MANAGED_GROUP_MEMBER'
        }]
      },
      {
        identityId: identityOne,
        scopeId: childScope,
        jidAliases: [rawPhoneJid],
        provenance: [{ kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG' }]
      }
    ]
  };
}

function reader(rows: WabpIdentitySourceRows): WabpIdentitySourceSnapshotReadAdapter {
  return {
    readFrozenIdentitySourceRows: vi.fn(async () => rows)
  };
}

function shuffledRows(): WabpIdentitySourceRows {
  const rows = baseRows();
  return {
    identities: [...rows.identities].reverse(),
    scopes: [...rows.scopes].reverse(),
    accountOwners: [...rows.accountOwners].reverse(),
    subowners: [...rows.subowners].reverse(),
    roleAssignments: [...rows.roleAssignments].reverse(),
    permissionOverrides: [...rows.permissionOverrides].reverse(),
    piwigoScopeBindings: [...rows.piwigoScopeBindings].reverse()
  };
}

function build(
  rows: WabpIdentitySourceRows,
  overrides: Partial<{
    canonicalizeJid: WabpCanonicalJid;
    piwigoJoinTokenFactory: (input: { scopeId: string; wabpCanonicalJid: string }) => string;
    captureEpochSha256: string;
  }> = {}
) {
  return buildWabpIdentitySourceSnapshot(rows, {
    canonicalizeJid: overrides.canonicalizeJid ?? canonicalizeJid,
    piwigoJoinTokenFactory: overrides.piwigoJoinTokenFactory
      ?? ((input) => createPiwigoJoinToken(hmacKey, input)),
    captureEpochSha256: overrides.captureEpochSha256 ?? captureEpochSha256,
    providerNamespace
  });
}

function expectCode(operation: () => unknown, code: string): WabpIdentitySourceSnapshotError {
  try {
    operation();
    expect.unreachable('snapshot construction should have failed');
  } catch (error) {
    expect(error).toBeInstanceOf(WabpIdentitySourceSnapshotError);
    expect((error as WabpIdentitySourceSnapshotError).code).toBe(code);
    return error as WabpIdentitySourceSnapshotError;
  }
}

describe('WABP identity source snapshot', () => {
  it('emits the deterministic golden payload and digest without raw identity attributes', async () => {
    const first = await exportWabpIdentitySourceSnapshot({
      reader: reader(baseRows()),
      canonicalizeJid,
      reconciliationHmacKey: hmacKey,
      captureEpochSha256,
      providerNamespace
    });
    const reordered = await exportWabpIdentitySourceSnapshot({
      reader: reader(shuffledRows()),
      canonicalizeJid,
      reconciliationHmacKey: hmacKey,
      captureEpochSha256,
      providerNamespace
    });
    const fixture = JSON.parse(await readFile(fixtureUrl, 'utf8')) as unknown;

    expect(reordered).toEqual(first);
    expect({
      snapshot: first.snapshot,
      sourceDigestSha256: first.sourceDigestSha256
    }).toEqual(fixture);
    expect(first.snapshot.joinToken).toEqual({
      algorithm: 'HMAC-SHA-256',
      domain: PIWIGO_JOIN_TOKEN_DOMAIN
    });
    expect(first.snapshot.captureEpochSha256).toBe(captureEpochSha256);
    expect(first.canonicalPayload).not.toContain(rawPhoneJid);
    expect(first.canonicalPayload).not.toContain(rawLidJid);
    expect(first.canonicalPayload).not.toMatch(/(?:whatsappJid|"wid"|phone|email|displayName)/iu);
    expect(first.canonicalPayload).not.toContain('generatedAt');
    expect(first.sourceDigestSha256).toMatch(/^[a-f0-9]{64}$/u);
  });

  it('uses the exact domain-separated shared HMAC contract and accepts an injected token function', async () => {
    expect(createPiwigoJoinToken(hmacKey, {
      scopeId: childScope,
      wabpCanonicalJid: rawPhoneJid
    })).toBe('e2b4cd8145f7c04240c3b5d4a8eec91416c79e7b6adf3d79a6945892a8473f01');

    const factory = vi.fn(() => 'a'.repeat(64));
    const artifact = await exportWabpIdentitySourceSnapshot({
      reader: reader({
        ...baseRows(),
        piwigoScopeBindings: [{
          identityId: identityOne,
          scopeId: childScope,
          jidAliases: [rawPhoneJid],
          provenance: [{ kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG' }]
        }]
      }),
      canonicalizeJid,
      piwigoJoinTokenFactory: factory,
      captureEpochSha256,
      providerNamespace
    });
    expect(factory).toHaveBeenCalledWith({
      scopeId: childScope,
      wabpCanonicalJid: rawPhoneJid
    });
    expect(artifact.snapshot.piwigoScopeAliases[0]?.piwigoJoinToken).toBe('a'.repeat(64));
  });

  it('fails closed on identity, scope, ownership, and authorization collisions', () => {
    const rows = baseRows();
    expectCode(
      () => build({ ...rows, identities: [...rows.identities, { identityId: identityOne }] }),
      'IDENTITY_COLLISION'
    );
    expectCode(
      () => build({ ...rows, scopes: [...rows.scopes, rows.scopes[0]!] }),
      'SCOPE_COLLISION'
    );
    expectCode(
      () => build({ ...rows, accountOwners: [...rows.accountOwners, rows.accountOwners[0]!] }),
      'OWNERSHIP_COLLISION'
    );
    expectCode(
      () => build({
        ...rows,
        roleAssignments: [...rows.roleAssignments, rows.roleAssignments[0]!]
      }),
      'AUTHORIZATION_COLLISION'
    );
    expectCode(
      () => build({
        ...rows,
        piwigoScopeBindings: [...rows.piwigoScopeBindings, rows.piwigoScopeBindings[0]!]
      }),
      'PIWIGO_BINDING_COLLISION'
    );
  });

  it('fails closed on missing references, cross-account parents, and cycles', () => {
    const rows = baseRows();
    expectCode(
      () => build({
        ...rows,
        roleAssignments: [{
          ...rows.roleAssignments[0]!,
          identityId: identityThree
        }]
      }),
      'REFERENTIAL_INTEGRITY'
    );
    expectCode(
      () => build({
        ...rows,
        scopes: rows.scopes.map((scope) => scope.scopeId === childScope
          ? { ...scope, parentScopeId: otherScope }
          : scope)
      }),
      'REFERENTIAL_INTEGRITY'
    );
    expectCode(
      () => build({
        ...rows,
        scopes: [
          { ...rows.scopes[0]!, parentScopeId: rootScope },
          { ...rows.scopes[1]!, parentScopeId: childScope }
        ]
      }),
      'SCOPE_CYCLE'
    );
  });

  it('retains stable account ownership even when the account has no scopes', () => {
    const snapshot = build({
      ...baseRows(),
      accountOwners: [{ accountId: 'account-without-scopes', identityId: identityOne }]
    });
    expect(snapshot.ownership).toContainEqual({
      kind: 'ACCOUNT_OWNER',
      accountId: 'account-without-scopes',
      identityId: identityOne,
      scopeIds: []
    });
  });

  it('requires complete, unambiguous, idempotently canonicalized Piwigo aliases', () => {
    const rows = baseRows();
    expectCode(
      () => build({
        ...rows,
        piwigoScopeBindings: [{
          identityId: identityOne,
          scopeId: childScope,
          jidAliases: [],
          provenance: [{ kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG' }]
        }]
      }),
      'MISSING_CANONICAL_ALIAS'
    );
    expectCode(
      () => build({
        ...rows,
        piwigoScopeBindings: [
          {
            identityId: identityOne,
            scopeId: childScope,
            jidAliases: [rawPhoneJid],
            provenance: [{ kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG' }]
          },
          {
            identityId: identityTwo,
            scopeId: childScope,
            jidAliases: [rawPhoneJid],
            provenance: [{ kind: 'PIWIGO_GALLERY_UPLOAD' }]
          }
        ]
      }),
      'ALIAS_AMBIGUITY'
    );
    const invalid = expectCode(
      () => build(rows, { canonicalizeJid: () => ` ${rawPhoneJid}` }),
      'INVALID_CANONICAL_ALIAS'
    );
    expect(invalid.message).not.toContain(rawPhoneJid);
    expectCode(
      () => build(rows, {
        canonicalizeJid: (jid) => jid === rawPhoneJid ? '351000000002@c.us' :
          jid === '351000000002@c.us' ? rawPhoneJid : jid
      }),
      'NON_IDEMPOTENT_CANONICALIZER'
    );
    expectCode(
      () => build(rows, { canonicalizeJid: () => '123456789@g.us' }),
      'INVALID_CANONICAL_ALIAS'
    );
    expectCode(
      () => build({
        ...rows,
        piwigoScopeBindings: [{
          identityId: identityOne,
          scopeId: childScope,
          jidAliases: [rawPhoneJid],
          provenance: []
        }]
      }),
      'REFERENTIAL_INTEGRITY'
    );
  });

  it('rejects short keys, malformed injected tokens, and cross-alias token collisions', async () => {
    await expect(exportWabpIdentitySourceSnapshot({
      reader: reader(baseRows()),
      canonicalizeJid,
      reconciliationHmacKey: Buffer.alloc(31),
      captureEpochSha256,
      providerNamespace
    })).rejects.toMatchObject({ code: 'INVALID_HMAC_KEY' });

    expectCode(
      () => build(baseRows(), { piwigoJoinTokenFactory: () => 'not-a-token' }),
      'INVALID_JOIN_TOKEN'
    );
    expectCode(
      () => build(baseRows(), { piwigoJoinTokenFactory: () => 'c'.repeat(64) }),
      'JOIN_TOKEN_COLLISION'
    );
  });

  it('requires the exact coordinated capture epoch in builder and export inputs', async () => {
    for (const invalid of [
      '',
      '9'.repeat(63),
      '9'.repeat(65),
      'A'.repeat(64),
      `${'9'.repeat(64)}\n`,
      undefined
    ]) {
      expectCode(
        () => buildWabpIdentitySourceSnapshot(baseRows(), {
          canonicalizeJid,
          piwigoJoinTokenFactory: (input) => createPiwigoJoinToken(hmacKey, input),
          captureEpochSha256: invalid as string,
          providerNamespace
        }),
        'INVALID_CAPTURE_EPOCH'
      );
    }

    const frozenReader = reader(baseRows());
    await expect(exportWabpIdentitySourceSnapshot({
      reader: frozenReader,
      canonicalizeJid,
      reconciliationHmacKey: hmacKey,
      captureEpochSha256: undefined as unknown as string,
      providerNamespace
    })).rejects.toMatchObject({ code: 'INVALID_CAPTURE_EPOCH' });
    expect(frozenReader.readFrozenIdentitySourceRows).not.toHaveBeenCalled();
  });
});
