import assert from 'node:assert/strict';
import test from 'node:test';
import {
  buildTopomareMfaMigrationPlan,
  classifyTopomareMfaMigrationState
} from '../apply-topomare-mfa-migration.mjs';

const exact = {
  receiptExists: true,
  rateExists: true,
  purposeConstraintDefinition:
    "CHECK ((purpose = ANY (ARRAY['TOPOMARE_LOGIN_OTP'::text, 'TOPOMARE_PASSWORD_RECOVERY_OTP'::text])))",
  receiptColumns: [
    'id', 'whatsAppAccountId', 'purpose', 'fingerprintKeyNamespace',
    'fingerprintKeyId', 'challengeHmac', 'recipientHmac', 'payloadHmac',
    'state', 'claimToken', 'claimExpiresAt', 'providerReceiptHmac',
    'providerAcceptedAt', 'failureCode', 'sentAt', 'createdAt', 'updatedAt'
  ],
  rateColumns: [
    'id', 'whatsAppAccountId', 'dimension', 'fingerprintKeyNamespace',
    'fingerprintKeyId', 'dimensionHmac', 'windowStartedAt', 'windowExpiresAt',
    'count', 'createdAt', 'updatedAt'
  ],
  receiptConstraints: [
    'TopomareMfaWhatsappReceipt_challenge_hmac_check',
    'TopomareMfaWhatsappReceipt_fingerprint_key_id_check',
    'TopomareMfaWhatsappReceipt_fingerprint_namespace_check',
    'TopomareMfaWhatsappReceipt_lifecycle_check',
    'TopomareMfaWhatsappReceipt_payload_hmac_check',
    'TopomareMfaWhatsappReceipt_pkey',
    'TopomareMfaWhatsappReceipt_purpose_check',
    'TopomareMfaWhatsappReceipt_recipient_hmac_check',
    'TopomareMfaWhatsappReceipt_state_check',
    'TopomareMfaWhatsappReceipt_whatsAppAccountId_fkey'
  ],
  rateConstraints: [
    'TopomareMfaWhatsappRateWindow_bounds_check',
    'TopomareMfaWhatsappRateWindow_count_check',
    'TopomareMfaWhatsappRateWindow_dimension_check',
    'TopomareMfaWhatsappRateWindow_dimension_hmac_check',
    'TopomareMfaWhatsappRateWindow_fingerprint_key_id_check',
    'TopomareMfaWhatsappRateWindow_fingerprint_namespace_check',
    'TopomareMfaWhatsappRateWindow_pkey',
    'TopomareMfaWhatsappRateWindow_whatsAppAccountId_fkey'
  ],
  receiptIndexes: [
    'TopomareMfaReceipt_account_purpose_challenge_key',
    'TopomareMfaWhatsappReceipt_pkey',
    'TopomareMfaWhatsappReceipt_sentAt_idx',
    'TopomareMfaWhatsappReceipt_state_claimExpiresAt_idx',
    'TopomareMfaWhatsappReceipt_whatsAppAccountId_fingerprintKeyId_i'
  ],
  rateIndexes: [
    'TopomareMfaRate_account_dimension_window_key',
    'TopomareMfaWhatsappRateWindow_pkey',
    'TopomareMfaWhatsappRateWindow_whatsAppAccountId_fingerprintKeyI',
    'TopomareMfaWhatsappRateWindow_windowExpiresAt_idx'
  ]
};

test('classifies only absent or exact MFA schema as deployable', () => {
  const absent = Object.fromEntries(Object.keys(exact).map((key) => [
    key,
    key.endsWith('Exists') ? false : key === 'purposeConstraintDefinition' ? '' : []
  ]));
  assert.equal(classifyTopomareMfaMigrationState(absent), 'absent');
  assert.equal(classifyTopomareMfaMigrationState(exact), 'exact-present');
  assert.equal(classifyTopomareMfaMigrationState({
    ...exact,
    purposeConstraintDefinition: "CHECK ((purpose = 'TOPOMARE_LOGIN_OTP'::text))"
  }), 'exact-login-only');
  assert.equal(classifyTopomareMfaMigrationState({
    ...exact,
    purposeConstraintDefinition:
      "CHECK ((purpose = ANY (ARRAY['TOPOMARE_LOGIN_OTP'::text, 'TOPOMARE_PASSWORD_RECOVERY_OTP'::text, 'UNREVIEWED'::text])))"
  }), 'drift');
  assert.equal(classifyTopomareMfaMigrationState({
    ...exact,
    receiptConstraints: exact.receiptConstraints.slice(1)
  }), 'drift');
});

test('binds the reviewed migration digest and current state into the plan', () => {
  const plan = buildTopomareMfaMigrationPlan('a'.repeat(64), 'absent');
  assert.equal(plan.plannedOutcome, 'applied');
  assert.deepEqual(plan.migrationNames, [
    '20260821010000_topomare_mfa_whatsapp_delivery',
    '20260827010000_topomare_mfa_password_recovery_purpose'
  ]);
  assert.match(plan.planSha256, /^[a-f0-9]{64}$/u);
  assert.throws(
    () => buildTopomareMfaMigrationPlan('a'.repeat(64), 'drift'),
    /divergent/u
  );
});
