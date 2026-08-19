import { createHash, createHmac } from 'node:crypto';
import { canonicalJson } from '@topomare/contracts';

export const PIWIGO_JOIN_TOKEN_DOMAIN =
  'topomare.identity-migration.wabp-piwigo-join.v1' as const;

const MAX_OPAQUE_ID_LENGTH = 255;
const MAX_CANONICAL_JID_LENGTH = 191;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const CONTROLLED_KEY = /^[A-Za-z0-9][A-Za-z0-9._-]*$/u;

export type WabpScopeKind =
  | 'GLOBAL'
  | 'COMMUNITY_LIKE'
  | 'GROUP_BUNDLE'
  | 'STANDALONE_GROUP'
  | 'SINGLE_GROUP';

export interface WabpSnapshotIdentityRow {
  identityId: string;
}

/**
 * accountId is the stable, opaque WhatsAppAccount.id. It is retained as
 * ownership provenance even when an account has no scopes.
 */
export interface WabpSnapshotScopeRow {
  scopeId: string;
  parentScopeId: string | null;
  kind: WabpScopeKind;
  accountId: string;
}

export interface WabpSnapshotAccountOwnerRow {
  accountId: string;
  identityId: string;
}

export interface WabpSnapshotSubownerRow {
  accountId: string;
  identityId: string;
  status: 'ACTIVE' | 'REVOKED';
}

export interface WabpSnapshotRoleAssignmentRow {
  identityId: string;
  scopeId: string;
  roleKey: string;
  expiresAt: Date | string | null;
  revokedAt: Date | string | null;
}

export interface WabpSnapshotPermissionOverrideRow {
  identityId: string;
  scopeId: string;
  permissionKey: string;
  effect: 'ALLOW' | 'DENY';
  expiresAt: Date | string | null;
}

/**
 * The adapter declares which identity/scope pairs are relevant to the Piwigo
 * reconciliation and supplies the unique canonical join aliases derived from
 * its receipt-bound raw evidence. Raw JIDs exist only in this in-memory source
 * shape and are never returned.
 */
export interface WabpSnapshotPiwigoScopeBindingRow {
  identityId: string;
  scopeId: string;
  jidAliases: readonly string[];
  provenance: readonly WabpPiwigoScopeBindingProvenance[];
}

export type WabpPiwigoScopeBindingProvenance =
  | {
      kind: 'ACTIVE_IDENTITY_ACCESS_RECORD';
      plane: 'BOT_ADMIN' | 'GROUP_ADMIN' | 'GROUP_MEMBER';
      sourceKind:
        | 'OWNER'
        | 'SUBOWNER'
        | 'ROLE_ASSIGNMENT'
        | 'PERMISSION_OVERRIDE'
        | 'MANAGED_GROUP_MEMBER'
        | 'MANAGED_GROUP_ADMIN'
        | 'MANUAL';
    }
  | { kind: 'PIWIGO_GALLERY_IDENTITY_CONFIG' }
  | { kind: 'PIWIGO_GALLERY_UPLOAD' };

export interface WabpIdentitySourceRows {
  identities: readonly WabpSnapshotIdentityRow[];
  scopes: readonly WabpSnapshotScopeRow[];
  accountOwners: readonly WabpSnapshotAccountOwnerRow[];
  subowners: readonly WabpSnapshotSubownerRow[];
  roleAssignments: readonly WabpSnapshotRoleAssignmentRow[];
  permissionOverrides: readonly WabpSnapshotPermissionOverrideRow[];
  piwigoScopeBindings: readonly WabpSnapshotPiwigoScopeBindingRow[];
}

/** The concrete adapter must read all rows from one frozen, consistent view. */
export interface WabpIdentitySourceSnapshotReadAdapter {
  readFrozenIdentitySourceRows(): Promise<WabpIdentitySourceRows>;
}

export type WabpCanonicalJid = (jid: string) => string;

export interface PiwigoJoinTokenInput {
  scopeId: string;
  wabpCanonicalJid: string;
}

export type PiwigoJoinTokenFactory = (input: PiwigoJoinTokenInput) => string;

export type WabpSnapshotTokenConfiguration =
  | {
      reconciliationHmacKey: Uint8Array;
      piwigoJoinTokenFactory?: never;
    }
  | {
      reconciliationHmacKey?: never;
      piwigoJoinTokenFactory: PiwigoJoinTokenFactory;
    };

export type WabpIdentitySourceSnapshotExportInput = WabpSnapshotTokenConfiguration & {
  reader: WabpIdentitySourceSnapshotReadAdapter;
  canonicalizeJid: WabpCanonicalJid;
  captureEpochSha256: string;
  providerNamespace: string;
};

export interface WabpIdentitySourceSnapshotV1 {
  schemaVersion: 1;
  source: 'WABP';
  captureEpochSha256: string;
  providerNamespace: string;
  joinToken: {
    algorithm: 'HMAC-SHA-256';
    domain: typeof PIWIGO_JOIN_TOKEN_DOMAIN;
  };
  identities: Array<{ identityId: string }>;
  scopes: Array<{
    accountId: string;
    scopeId: string;
    parentScopeId: string | null;
    kind: WabpScopeKind;
  }>;
  ownership: Array<
    | {
        kind: 'ACCOUNT_OWNER';
        accountId: string;
        identityId: string;
        scopeIds: string[];
      }
    | {
        kind: 'SUBOWNER';
        accountId: string;
        identityId: string;
        scopeIds: string[];
        status: 'ACTIVE' | 'REVOKED';
      }
  >;
  authorizations: Array<
    | {
        kind: 'ROLE_ASSIGNMENT';
        identityId: string;
        scopeId: string;
        roleKey: string;
        expiresAt: string | null;
        revokedAt: string | null;
      }
    | {
        kind: 'PERMISSION_OVERRIDE';
        identityId: string;
        scopeId: string;
        permissionKey: string;
        effect: 'ALLOW' | 'DENY';
        expiresAt: string | null;
      }
  >;
  piwigoScopeAliases: Array<{
    identityId: string;
    scopeId: string;
    piwigoJoinToken: string;
    provenance: WabpPiwigoScopeBindingProvenance[];
  }>;
}

export interface WabpIdentitySourceSnapshotArtifact {
  snapshot: WabpIdentitySourceSnapshotV1;
  canonicalPayload: string;
  sourceDigestSha256: string;
}

export type WabpIdentitySourceSnapshotErrorCode =
  | 'INVALID_SOURCE_VALUE'
  | 'INVALID_CAPTURE_EPOCH'
  | 'IDENTITY_COLLISION'
  | 'SCOPE_COLLISION'
  | 'OWNERSHIP_COLLISION'
  | 'AUTHORIZATION_COLLISION'
  | 'PIWIGO_BINDING_COLLISION'
  | 'REFERENTIAL_INTEGRITY'
  | 'SCOPE_CYCLE'
  | 'MISSING_CANONICAL_ALIAS'
  | 'INVALID_CANONICAL_ALIAS'
  | 'NON_IDEMPOTENT_CANONICALIZER'
  | 'ALIAS_AMBIGUITY'
  | 'INVALID_HMAC_KEY'
  | 'INVALID_JOIN_TOKEN'
  | 'JOIN_TOKEN_COLLISION';

export class WabpIdentitySourceSnapshotError extends Error {
  constructor(
    readonly code: WabpIdentitySourceSnapshotErrorCode,
    message: string,
    readonly stableAnchors: readonly string[] = []
  ) {
    super(message);
    this.name = 'WabpIdentitySourceSnapshotError';
  }
}

export async function exportWabpIdentitySourceSnapshot(
  input: WabpIdentitySourceSnapshotExportInput
): Promise<WabpIdentitySourceSnapshotArtifact> {
  const captureEpochSha256 = validCaptureEpochSha256(input.captureEpochSha256);
  const rows = await input.reader.readFrozenIdentitySourceRows();
  const snapshot = buildWabpIdentitySourceSnapshot(rows, {
    canonicalizeJid: input.canonicalizeJid,
    piwigoJoinTokenFactory: tokenFactory(input),
    captureEpochSha256,
    providerNamespace: input.providerNamespace
  });
  const canonicalPayload = canonicalJson(snapshot);
  return {
    snapshot,
    canonicalPayload,
    sourceDigestSha256: sha256(canonicalPayload)
  };
}

export function buildWabpIdentitySourceSnapshot(
  rows: WabpIdentitySourceRows,
  options: {
    canonicalizeJid: WabpCanonicalJid;
    piwigoJoinTokenFactory: PiwigoJoinTokenFactory;
    captureEpochSha256: string;
    providerNamespace: string;
  }
): WabpIdentitySourceSnapshotV1 {
  const captureEpochSha256 = validCaptureEpochSha256(options.captureEpochSha256);
  const identityIds = checkedUnique(
    rows.identities.map((row) => opaqueId(row.identityId, 'identityId')),
    'IDENTITY_COLLISION',
    'WABP identity anchors must be unique.'
  );
  const identityIdSet = new Set(identityIds);

  const scopeRows = rows.scopes.map((row) => ({
    scopeId: opaqueId(row.scopeId, 'scopeId'),
    parentScopeId: row.parentScopeId === null
      ? null
      : opaqueId(row.parentScopeId, 'parentScopeId'),
    kind: scopeKind(row.kind),
    accountId: opaqueId(row.accountId, 'accountId')
  }));
  checkedUnique(
    scopeRows.map((row) => row.scopeId),
    'SCOPE_COLLISION',
    'WABP scope anchors must be unique.'
  );
  const scopeById = new Map(scopeRows.map((row) => [row.scopeId, row]));
  validateScopeTree(scopeRows, scopeById);

  const scopesByAccount = new Map<string, string[]>();
  for (const scope of scopeRows) {
    const accountScopes = scopesByAccount.get(scope.accountId) ?? [];
    accountScopes.push(scope.scopeId);
    scopesByAccount.set(scope.accountId, accountScopes);
  }
  for (const accountScopes of scopesByAccount.values()) {
    accountScopes.sort(compareStrings);
  }

  const ownership = buildOwnership(
    rows.accountOwners,
    rows.subowners,
    identityIdSet,
    scopesByAccount
  );
  const authorizations = buildAuthorizations(
    rows.roleAssignments,
    rows.permissionOverrides,
    identityIdSet,
    scopeById
  );
  const piwigoScopeAliases = buildPiwigoScopeAliases(
    rows.piwigoScopeBindings,
    identityIdSet,
    scopeById,
    options
  );

  return {
    schemaVersion: 1,
    source: 'WABP',
    captureEpochSha256,
    providerNamespace: providerNamespace(options.providerNamespace),
    joinToken: {
      algorithm: 'HMAC-SHA-256',
      domain: PIWIGO_JOIN_TOKEN_DOMAIN
    },
    identities: identityIds.sort(compareStrings).map((identityId) => ({ identityId })),
    scopes: scopeRows.sort(compareScopes),
    ownership,
    authorizations,
    piwigoScopeAliases
  };
}

export function createPiwigoJoinToken(
  reconciliationHmacKey: Uint8Array,
  input: PiwigoJoinTokenInput
): string {
  if (reconciliationHmacKey.byteLength < 32) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_HMAC_KEY',
      'The reconciliation HMAC key must contain at least 32 bytes.'
    );
  }
  const scopeId = opaqueId(input.scopeId, 'scopeId');
  const wabpCanonicalJid = validCanonicalJid(input.wabpCanonicalJid);
  const preimage = `${PIWIGO_JOIN_TOKEN_DOMAIN}\n${canonicalJson({
    scopeId,
    wabpCanonicalJid
  })}`;
  return createHmac('sha256', reconciliationHmacKey).update(preimage, 'utf8').digest('hex');
}

function tokenFactory(input: WabpIdentitySourceSnapshotExportInput): PiwigoJoinTokenFactory {
  if (input.reconciliationHmacKey !== undefined) {
    if (input.reconciliationHmacKey.byteLength < 32) {
      throw new WabpIdentitySourceSnapshotError(
        'INVALID_HMAC_KEY',
        'The reconciliation HMAC key must contain at least 32 bytes.'
      );
    }
    const key = Uint8Array.from(input.reconciliationHmacKey);
    return (tokenInput) => createPiwigoJoinToken(key, tokenInput);
  }
  return input.piwigoJoinTokenFactory;
}

function buildOwnership(
  ownerRows: readonly WabpSnapshotAccountOwnerRow[],
  subownerRows: readonly WabpSnapshotSubownerRow[],
  identityIds: ReadonlySet<string>,
  scopesByAccount: ReadonlyMap<string, readonly string[]>
): WabpIdentitySourceSnapshotV1['ownership'] {
  const ownerAccounts = new Set<string>();
  const ownerIdentities = new Set<string>();
  const result: WabpIdentitySourceSnapshotV1['ownership'] = [];

  for (const row of ownerRows) {
    const identityId = referencedIdentity(row.identityId, identityIds);
    const accountId = opaqueId(row.accountId, 'accountId');
    if (ownerAccounts.has(accountId) || ownerIdentities.has(identityId)) {
      throw new WabpIdentitySourceSnapshotError(
        'OWNERSHIP_COLLISION',
        'An account or stable identity has more than one account-owner claim.',
        [identityId]
      );
    }
    ownerAccounts.add(accountId);
    ownerIdentities.add(identityId);
    result.push({
      kind: 'ACCOUNT_OWNER',
      accountId,
      identityId,
      scopeIds: accountScopeIds(accountId, scopesByAccount)
    });
  }

  const subownerKeys = new Set<string>();
  for (const row of subownerRows) {
    const identityId = referencedIdentity(row.identityId, identityIds);
    const accountId = opaqueId(row.accountId, 'accountId');
    const scopeIds = accountScopeIds(accountId, scopesByAccount);
    const key = `${accountId}\u0000${identityId}`;
    if (subownerKeys.has(key)) {
      throw new WabpIdentitySourceSnapshotError(
        'OWNERSHIP_COLLISION',
        'A stable identity has duplicate subowner claims for one account.',
        [identityId, ...scopeIds]
      );
    }
    subownerKeys.add(key);
    result.push({
      kind: 'SUBOWNER',
      accountId,
      identityId,
      scopeIds,
      status: subownerStatus(row.status)
    });
  }

  const serialized = new Set<string>();
  for (const claim of result) {
    const key = canonicalJson(claim);
    if (serialized.has(key)) {
      throw new WabpIdentitySourceSnapshotError(
        'OWNERSHIP_COLLISION',
        'Distinct source ownership rows collapse to the same public claim.',
        [claim.identityId, ...claim.scopeIds]
      );
    }
    serialized.add(key);
  }
  return result.sort(compareOwnership);
}

function buildAuthorizations(
  roleRows: readonly WabpSnapshotRoleAssignmentRow[],
  overrideRows: readonly WabpSnapshotPermissionOverrideRow[],
  identityIds: ReadonlySet<string>,
  scopes: ReadonlyMap<string, WabpSnapshotScopeRow>
): WabpIdentitySourceSnapshotV1['authorizations'] {
  const result: WabpIdentitySourceSnapshotV1['authorizations'] = [];
  for (const row of roleRows) {
    result.push({
      kind: 'ROLE_ASSIGNMENT',
      identityId: referencedIdentity(row.identityId, identityIds),
      scopeId: referencedScope(row.scopeId, scopes),
      roleKey: controlledKey(row.roleKey, 'roleKey'),
      expiresAt: canonicalInstant(row.expiresAt, 'expiresAt'),
      revokedAt: canonicalInstant(row.revokedAt, 'revokedAt')
    });
  }
  for (const row of overrideRows) {
    result.push({
      kind: 'PERMISSION_OVERRIDE',
      identityId: referencedIdentity(row.identityId, identityIds),
      scopeId: referencedScope(row.scopeId, scopes),
      permissionKey: controlledKey(row.permissionKey, 'permissionKey'),
      effect: permissionEffect(row.effect),
      expiresAt: canonicalInstant(row.expiresAt, 'expiresAt')
    });
  }

  const seen = new Set<string>();
  for (const authorization of result) {
    const key = canonicalJson(authorization);
    if (seen.has(key)) {
      throw new WabpIdentitySourceSnapshotError(
        'AUTHORIZATION_COLLISION',
        'Duplicate authorization provenance would be ambiguous after projection.',
        [authorization.identityId, authorization.scopeId]
      );
    }
    seen.add(key);
  }
  return result.sort(compareAuthorizations);
}

function buildPiwigoScopeAliases(
  bindingRows: readonly WabpSnapshotPiwigoScopeBindingRow[],
  identityIds: ReadonlySet<string>,
  scopes: ReadonlyMap<string, WabpSnapshotScopeRow>,
  options: {
    canonicalizeJid: WabpCanonicalJid;
    piwigoJoinTokenFactory: PiwigoJoinTokenFactory;
  }
): WabpIdentitySourceSnapshotV1['piwigoScopeAliases'] {
  const bindingKeys = new Set<string>();
  const aliasOwners = new Map<string, string>();
  const tokenOwners = new Map<string, string>();
  const result: WabpIdentitySourceSnapshotV1['piwigoScopeAliases'] = [];

  for (const binding of bindingRows) {
    const identityId = referencedIdentity(binding.identityId, identityIds);
    const scopeId = referencedScope(binding.scopeId, scopes);
    const bindingKey = `${identityId}\u0000${scopeId}`;
    if (bindingKeys.has(bindingKey)) {
      throw new WabpIdentitySourceSnapshotError(
        'PIWIGO_BINDING_COLLISION',
        'A stable identity and scope pair has more than one Piwigo binding row.',
        [identityId, scopeId]
      );
    }
    bindingKeys.add(bindingKey);
    if (binding.jidAliases.length === 0) {
      throw new WabpIdentitySourceSnapshotError(
        'MISSING_CANONICAL_ALIAS',
        'A Piwigo-relevant identity and scope pair has no canonicalizable alias.',
        [identityId, scopeId]
      );
    }
    const provenance = canonicalPiwigoBindingProvenance(
      binding.provenance,
      identityId,
      scopeId
    );

    const bindingAliases = new Set<string>();
    for (const rawJid of binding.jidAliases) {
      const canonicalJid = canonicalizeJid(rawJid, options.canonicalizeJid, identityId, scopeId);
      if (bindingAliases.has(canonicalJid)) {
        throw new WabpIdentitySourceSnapshotError(
          'PIWIGO_BINDING_COLLISION',
          'Two aliases collapse to the same canonical alias for one identity and scope.',
          [identityId, scopeId]
        );
      }
      bindingAliases.add(canonicalJid);

      const scopedAliasKey = `${scopeId}\u0000${canonicalJid}`;
      const existingIdentityId = aliasOwners.get(scopedAliasKey);
      if (existingIdentityId !== undefined && existingIdentityId !== identityId) {
        throw new WabpIdentitySourceSnapshotError(
          'ALIAS_AMBIGUITY',
          'One canonical scoped alias resolves to multiple stable identities.',
          [existingIdentityId, identityId, scopeId].sort(compareStrings)
        );
      }
      aliasOwners.set(scopedAliasKey, identityId);

      let piwigoJoinToken: string;
      try {
        piwigoJoinToken = options.piwigoJoinTokenFactory({
          scopeId,
          wabpCanonicalJid: canonicalJid
        });
      } catch {
        throw new WabpIdentitySourceSnapshotError(
          'INVALID_JOIN_TOKEN',
          'The injected Piwigo join-token function failed.',
          [identityId, scopeId]
        );
      }
      if (!SHA256_HEX.test(piwigoJoinToken)) {
        throw new WabpIdentitySourceSnapshotError(
          'INVALID_JOIN_TOKEN',
          'Piwigo join tokens must be lowercase SHA-256 hexadecimal values.',
          [identityId, scopeId]
        );
      }

      const tokenOwner = `${identityId}\u0000${scopeId}\u0000${canonicalJid}`;
      const existingTokenOwner = tokenOwners.get(piwigoJoinToken);
      if (existingTokenOwner !== undefined && existingTokenOwner !== tokenOwner) {
        throw new WabpIdentitySourceSnapshotError(
          'JOIN_TOKEN_COLLISION',
          'A Piwigo join token collides across distinct source aliases.',
          [identityId, scopeId]
        );
      }
      tokenOwners.set(piwigoJoinToken, tokenOwner);
      result.push({ identityId, scopeId, piwigoJoinToken, provenance });
    }
  }

  return result.sort(comparePiwigoAliases);
}

function validateScopeTree(
  scopes: readonly WabpSnapshotScopeRow[],
  byId: ReadonlyMap<string, WabpSnapshotScopeRow>
): void {
  for (const scope of scopes) {
    if (scope.parentScopeId === null) continue;
    const parent = byId.get(scope.parentScopeId);
    if (!parent || parent.accountId !== scope.accountId) {
      throw new WabpIdentitySourceSnapshotError(
        'REFERENTIAL_INTEGRITY',
        'A scope parent is missing or belongs to a different account.',
        [scope.scopeId, scope.parentScopeId].sort(compareStrings)
      );
    }
  }

  for (const scope of scopes) {
    const visited = new Set<string>();
    let current: WabpSnapshotScopeRow | undefined = scope;
    while (current) {
      if (visited.has(current.scopeId)) {
        throw new WabpIdentitySourceSnapshotError(
          'SCOPE_CYCLE',
          'The WABP scope hierarchy contains a cycle.',
          [...visited].sort(compareStrings)
        );
      }
      visited.add(current.scopeId);
      current = current.parentScopeId === null ? undefined : byId.get(current.parentScopeId);
    }
  }
}

function canonicalizeJid(
  rawJid: string,
  canonicalizer: WabpCanonicalJid,
  identityId: string,
  scopeId: string
): string {
  let canonical: unknown;
  try {
    canonical = canonicalizer(rawJid);
  } catch {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_CANONICAL_ALIAS',
      'The injected WABP JID canonicalizer rejected an alias.',
      [identityId, scopeId]
    );
  }
  if (typeof canonical !== 'string') {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_CANONICAL_ALIAS',
      'The injected WABP JID canonicalizer returned a non-string value.',
      [identityId, scopeId]
    );
  }
  const validated = validCanonicalJid(canonical, [identityId, scopeId]);

  let repeated: unknown;
  try {
    repeated = canonicalizer(validated);
  } catch {
    throw new WabpIdentitySourceSnapshotError(
      'NON_IDEMPOTENT_CANONICALIZER',
      'The injected WABP JID canonicalizer does not accept its own output.',
      [identityId, scopeId]
    );
  }
  if (repeated !== validated) {
    throw new WabpIdentitySourceSnapshotError(
      'NON_IDEMPOTENT_CANONICALIZER',
      'The injected WABP JID canonicalizer is not idempotent.',
      [identityId, scopeId]
    );
  }
  return validated;
}

function validCanonicalJid(value: string, stableAnchors: readonly string[] = []): string {
  if (
    value.length === 0 ||
    value.length > MAX_CANONICAL_JID_LENGTH ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value) ||
    !/^(?:\d{7,15}@c\.us|\d{1,30}@lid)$/u.test(value)
  ) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_CANONICAL_ALIAS',
      'A canonical WABP JID must be a private phone @c.us or @lid identity in exact WABP form.',
      stableAnchors
    );
  }
  return value;
}

function accountScopeIds(
  accountId: string,
  scopesByAccount: ReadonlyMap<string, readonly string[]>
): string[] {
  return [...(scopesByAccount.get(accountId) ?? [])];
}

function referencedIdentity(value: string, identities: ReadonlySet<string>): string {
  const identityId = opaqueId(value, 'identityId');
  if (!identities.has(identityId)) {
    throw new WabpIdentitySourceSnapshotError(
      'REFERENTIAL_INTEGRITY',
      'A source row references an unknown stable WABP identity.',
      [identityId]
    );
  }
  return identityId;
}

function referencedScope(
  value: string,
  scopes: ReadonlyMap<string, WabpSnapshotScopeRow>
): string {
  const scopeId = opaqueId(value, 'scopeId');
  if (!scopes.has(scopeId)) {
    throw new WabpIdentitySourceSnapshotError(
      'REFERENTIAL_INTEGRITY',
      'A source row references an unknown stable WABP scope.',
      [scopeId]
    );
  }
  return scopeId;
}

function checkedUnique(
  values: readonly string[],
  code: 'IDENTITY_COLLISION' | 'SCOPE_COLLISION',
  message: string
): string[] {
  const seen = new Set<string>();
  for (const value of values) {
    if (seen.has(value)) {
      throw new WabpIdentitySourceSnapshotError(code, message, [value]);
    }
    seen.add(value);
  }
  return [...values];
}

function opaqueId(value: string, label: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > MAX_OPAQUE_ID_LENGTH ||
    value !== value.trim() ||
    /\s/u.test(value)
  ) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_SOURCE_VALUE',
      `${label} must be a trimmed, nonempty opaque identifier.`
    );
  }
  return value;
}

function controlledKey(value: string, label: string): string {
  if (typeof value !== 'string' || value.length > MAX_OPAQUE_ID_LENGTH || !CONTROLLED_KEY.test(value)) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_SOURCE_VALUE',
      `${label} is not a valid controlled authorization key.`
    );
  }
  return value;
}

function providerNamespace(value: string): string {
  if (
    typeof value !== 'string' ||
    value.length === 0 ||
    value.length > 1_000 ||
    value !== value.trim() ||
    /[\u0000-\u001f\u007f]/u.test(value)
  ) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_SOURCE_VALUE',
      'providerNamespace must be an explicit trimmed deployment namespace.'
    );
  }
  return value;
}

function validCaptureEpochSha256(value: string): string {
  if (typeof value !== 'string' || !SHA256_HEX.test(value)) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_CAPTURE_EPOCH',
      'captureEpochSha256 must be the exact lowercase SHA-256 digest of the coordinated freeze manifest.'
    );
  }
  return value;
}

function canonicalInstant(value: Date | string | null, label: string): string | null {
  if (value === null) return null;
  const instant = value instanceof Date ? new Date(value.getTime()) : new Date(value);
  if (Number.isNaN(instant.getTime())) {
    throw new WabpIdentitySourceSnapshotError(
      'INVALID_SOURCE_VALUE',
      `${label} is not a valid timestamp.`
    );
  }
  return instant.toISOString();
}

function scopeKind(value: WabpScopeKind): WabpScopeKind {
  if (!['GLOBAL', 'COMMUNITY_LIKE', 'GROUP_BUNDLE', 'STANDALONE_GROUP', 'SINGLE_GROUP'].includes(value)) {
    throw new WabpIdentitySourceSnapshotError('INVALID_SOURCE_VALUE', 'Unknown WABP scope kind.');
  }
  return value;
}

function subownerStatus(value: WabpSnapshotSubownerRow['status']): WabpSnapshotSubownerRow['status'] {
  if (value !== 'ACTIVE' && value !== 'REVOKED') {
    throw new WabpIdentitySourceSnapshotError('INVALID_SOURCE_VALUE', 'Unknown subowner status.');
  }
  return value;
}

function permissionEffect(
  value: WabpSnapshotPermissionOverrideRow['effect']
): WabpSnapshotPermissionOverrideRow['effect'] {
  if (value !== 'ALLOW' && value !== 'DENY') {
    throw new WabpIdentitySourceSnapshotError('INVALID_SOURCE_VALUE', 'Unknown permission effect.');
  }
  return value;
}

function compareStrings(left: string, right: string): number {
  return left < right ? -1 : left > right ? 1 : 0;
}

function compareScopes(
  left: WabpIdentitySourceSnapshotV1['scopes'][number],
  right: WabpIdentitySourceSnapshotV1['scopes'][number]
): number {
  return compareStrings(left.scopeId, right.scopeId);
}

function compareOwnership(
  left: WabpIdentitySourceSnapshotV1['ownership'][number],
  right: WabpIdentitySourceSnapshotV1['ownership'][number]
): number {
  return compareStrings(left.identityId, right.identityId)
    || compareStrings(left.kind, right.kind)
    || compareStrings(left.accountId, right.accountId)
    || compareStrings(left.scopeIds.join('\u0000'), right.scopeIds.join('\u0000'));
}

function canonicalPiwigoBindingProvenance(
  values: readonly WabpPiwigoScopeBindingProvenance[],
  identityId: string,
  scopeId: string
): WabpPiwigoScopeBindingProvenance[] {
  if (values.length === 0) {
    throw new WabpIdentitySourceSnapshotError(
      'REFERENTIAL_INTEGRITY',
      'A Piwigo-scoped alias must name explicit source provenance.',
      [identityId, scopeId]
    );
  }
  const result = values.map((value): WabpPiwigoScopeBindingProvenance => {
    if (value.kind === 'ACTIVE_IDENTITY_ACCESS_RECORD') {
      const planes = ['BOT_ADMIN', 'GROUP_ADMIN', 'GROUP_MEMBER'] as const;
      const sources = [
        'OWNER',
        'SUBOWNER',
        'ROLE_ASSIGNMENT',
        'PERMISSION_OVERRIDE',
        'MANAGED_GROUP_MEMBER',
        'MANAGED_GROUP_ADMIN',
        'MANUAL'
      ] as const;
      if (!planes.includes(value.plane) || !sources.includes(value.sourceKind)) {
        throw new WabpIdentitySourceSnapshotError(
          'INVALID_SOURCE_VALUE',
          'A Piwigo binding names invalid active-access provenance.',
          [identityId, scopeId]
        );
      }
      return { kind: value.kind, plane: value.plane, sourceKind: value.sourceKind };
    }
    if (
      value.kind !== 'PIWIGO_GALLERY_IDENTITY_CONFIG' &&
      value.kind !== 'PIWIGO_GALLERY_UPLOAD'
    ) {
      throw new WabpIdentitySourceSnapshotError(
        'INVALID_SOURCE_VALUE',
        'A Piwigo binding names unknown source provenance.',
        [identityId, scopeId]
      );
    }
    return { kind: value.kind };
  }).sort((left, right) => compareStrings(canonicalJson(left), canonicalJson(right)));

  const seen = new Set<string>();
  for (const value of result) {
    const key = canonicalJson(value);
    if (seen.has(key)) {
      throw new WabpIdentitySourceSnapshotError(
        'PIWIGO_BINDING_COLLISION',
        'A Piwigo binding contains duplicate provenance.',
        [identityId, scopeId]
      );
    }
    seen.add(key);
  }
  return result;
}

function compareAuthorizations(
  left: WabpIdentitySourceSnapshotV1['authorizations'][number],
  right: WabpIdentitySourceSnapshotV1['authorizations'][number]
): number {
  return compareStrings(left.identityId, right.identityId)
    || compareStrings(left.scopeId, right.scopeId)
    || compareStrings(canonicalJson(left), canonicalJson(right));
}

function comparePiwigoAliases(
  left: WabpIdentitySourceSnapshotV1['piwigoScopeAliases'][number],
  right: WabpIdentitySourceSnapshotV1['piwigoScopeAliases'][number]
): number {
  return compareStrings(left.identityId, right.identityId)
    || compareStrings(left.scopeId, right.scopeId)
    || compareStrings(left.piwigoJoinToken, right.piwigoJoinToken);
}

function sha256(value: string): string {
  return createHash('sha256').update(value, 'utf8').digest('hex');
}
