# Topomare MFA WhatsApp Delivery

This applies only to the maintainers' Topomare deployment. A standalone
installation doesn't use it.

The selected account runtime can provide two private, purpose-bound delivery
routes (login codes and password recovery codes) for the Topomare Keycloak MFA
provider. They are disabled unless the account's dedicated supplemental group,
bearer, stable fingerprint key, and artifact-derived runtime receipt are all
configured. This boundary is independent of the Piwigo Gallery plugin and is
never exposed through `/internal/admin/actions`.

Sending login codes is a role of one account (the sender, on host port `3220`).
**Move a community** refuses to move a registration scope away from the sender
account, so move the sender role first (see
[Moving a community](account-runtime-isolation.md#moving-a-community-to-another-account)).

With crew failover, the sender is a crew role (`login-codes`, see
[Crew roles](account-runtime-isolation.md#crew-roles-failing-over-a-service)):
the host's crew relay holds `127.0.0.1:3220` and forwards to the employer,
or to a ready standby while the employer is down. Each crew sender then sets
`TOPOMARE_MFA_WHATSAPP_VIA_CREW_RELAY=true` and its own
`ACCOUNT_RUNTIME_HOST_PORT` (not 3220), and has its own receipt. The receipt's
loopback origin stays `http://127.0.0.1:3220`; its configuration digest
covers the sender's own port and `loopbackRelay: "crew"`. `image_manifest.py`
refuses a relayed sender that the relay configuration does not list on that
port, and the release check asks each sender for its readiness on its own
port. Keycloak and the gateway don't change.

## Network boundary

Production Keycloak calls the canonical private TLS URL:

```text
https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp
https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-password-recovery-otp
```

The deployable gateway prerequisite is the separately reviewed Topomare release
containing `ops/gateway/render-caddy.mjs`, `ops/gateway/policy.mjs`, and
`ops/gateway/policy.v1.json`. That contract owns the private TLS listener for
`mfa-delivery.internal.topomare.de` on the canonical port 443 (Keycloak reaches it
over the host's private address; the earlier `:8443` listener is only a retained
legacy rollback, and `image_manifest.py` accepts either origin in a receipt),
permits only these exact `POST` routes, preserves `Authorization` and
`Idempotency-Key`, and proxies to `http://127.0.0.1:3220`. It denies all other
methods and paths and has no public or `wabp.topomare.de` route. Do not substitute
a prose-only reverse-proxy rule or another hostname.

The bearer file contains the same 16–4096 byte visible-ASCII token mounted into
Keycloak, but it is a separately mounted receiver copy. The fingerprint file
contains a stable 43–128 character base64url key used only for HMAC fingerprints.
Both are exact absolute, single-link, non-symlink regular files owned by the
release contract and group-readable only at mode `0440`. Their paths and values must be distinct from each
other, `BOT_INTERNAL_ADMIN_TOKEN`, OIDC/calendar secrets, encryption keys, and
Vault credentials. Compose passes only receiver file paths, never plaintext
values. Only the selected account runtime's `bot` service receives the three
mounts; `migrate`, `worker`, `operator-console`, and every other account runtime
must receive neither the receiver environment nor the files.

## HTTP contract

```http
POST /v1/whatsapp/topomare-login-otp
Authorization: Bearer <dedicated token>
Idempotency-Key: <43-character base64url Keycloak challenge ID>
Content-Type: application/json
```

```json
{
  "schemaVersion": 2,
  "purpose": "TOPOMARE_LOGIN_OTP",
  "locale": "pt-PT",
  "recipient": "+351900000001",
  "code": "01234567",
  "expiresInSeconds": 300
}
```

Password recovery uses the recovery route, purpose
`TOPOMARE_PASSWORD_RECOVERY_OTP`, and an idempotency key formatted as
`password-recovery-` followed by the 43-character challenge ID. Login uses the
unprefixed challenge ID. The only accepted locales are `pt-PT` and `en`.
Schema v1, a purpose on the wrong route, a wrong idempotency format, and any
other locale fail closed.

Unknown fields, route-mismatched purposes, non-E.164 recipients, non-eight-digit codes,
alternate expiry, missing or repeated headers, non-JSON content, and bodies over
1 KiB fail closed. Bearer authentication runs before Fastify parses the body.
Success is exactly `204 No Content` with no body. Responses include
`Cache-Control: no-store`, `Pragma: no-cache`, and
`X-Content-Type-Options: nosniff`. Expected failures are `400`, `401`, `409`,
`413`, `415`, `425`, `429` with `Retry-After`, or `503`; Keycloak treats every
non-204 result as delivery failure.

The recipient resolves through the authoritative identity service using the
whatsmeow projection. Its resolved digits must exactly equal the request's E.164
digits and the resolved delivery address must be a known contact. Delivery is
pinned to whatsmeow and that exact remote, requires server acknowledgement, and
uses a challenge-bound HMAC idempotency key. OTP sends bypass chat-archive
capture so the code and rendered message are not persisted there. The localized
rendering must contain the requested code exactly once, contain no carriage
return/NUL, and fit within 512 UTF-8 bytes; this prevents the transport's normal
long-text chunking from turning one challenge into multiple messages. The service
uses one 4500 ms end-to-end deadline captured at HTTP request arrival, below
Keycloak's 5000 ms request timeout. Release receipt verification, exact
whatsmeow/sender-account readiness, header checks, body parsing, receipt work,
identity/contact resolution, localization, send, completion, and audit all consume that
same budget; a delayed preflight cannot start a new delivery clock.
The provider call is normally capped at 2500 ms (and may never exceed 3000 ms),
uses the remaining request budget, and carries an absolute `notAfter` constraint
that the whatsmeow daemon checks immediately before mutation. A provider call
that crossed the cancellation boundary can still have an irreducibly uncertain
outcome; it becomes terminal `AMBIGUOUS` and is never automatically resent.

## Idempotency, rate, and audit

Before sending, one serializable database transaction claims a receipt and
admits the account and recipient rate dimensions. The stored challenge,
recipient, complete-payload, and provider-receipt values are HMAC-SHA-256
fingerprints keyed by the dedicated stable fingerprint key; neither raw
recipient, code, provider message ID/JID, nor rendered text is stored. The
non-secret fingerprint namespace and key ID are bound into the release receipt
configuration hash and every durable receipt/rate row. Startup and admission
fail closed if retained rows belong to another key ID, so replacing the key at
the same path cannot silently reset dedupe or limits. A confirmed
same-key/same-payload replay returns 204 without sending or consuming rate again.
A changed payload under the same key returns 409.

A processing claim is never taken over for another send. While its short lease
is active, replay returns 425. An expired claim becomes terminal `AMBIGUOUS` and
returns 409. Provider exceptions, timeouts, invalid provider receipts, and a
failure to durably complete an accepted send also become terminal ambiguous
records. This favors one delivery over automatic duplication.

Defaults are five new challenges per recipient and 60 per WhatsApp account in
each ten-minute fixed window. Configure them with:

```env
TOPOMARE_MFA_WHATSAPP_RECIPIENT_LIMIT=5
TOPOMARE_MFA_WHATSAPP_ACCOUNT_LIMIT=60
TOPOMARE_MFA_WHATSAPP_RATE_WINDOW_SECONDS=600
TOPOMARE_MFA_WHATSAPP_SEND_TIMEOUT_MS=2500
```

Audit events contain only purpose, status, provider ID, safe failure code, and
domain-separated HMAC fingerprints of the account, session, runtime binding,
resolved identity when available, challenge, recipient, payload, and provider
receipt. They never contain the bearer, fingerprint
key, request body, code, raw phone number, provider message ID/JID, or rendered
message. Authenticated preflight, header, parser, and body-limit failures await a
credential-free audit attempt within the same request deadline and identify the
sender runtime by HMAC. That denial audit is best effort if its database is
unavailable or the deadline is exhausted; it is not claimed as a durable receipt.
For claimed deliveries, the receipt table is the durable outcome record if the
secondary audit-log write is unavailable. Reject unauthenticated traffic at the gateway as well; the
runtime deliberately does not parse or audit its untrusted body.

Localization is driven solely by the locale sent in the authenticated request,
which is the Hub's current language for that authentication transaction. It
does not consult the recipient's bot identity, group, scope, or an installed
scope language pack. The security-critical English and Portuguese templates
are built into the runtime; the checked-in `pt-PT` language pack contains the
same entries. This outbound send bypasses inbound command and flow dispatch, so
an unrelated ongoing bot flow is neither advanced nor cancelled.

## Rollout and rollback

Before enabling the gateway, apply only the append-only Topomare MFA migrations.
Do not use the broad `prisma:migrate` command for a Phase-1 release while an
older Gallery-only migration remains pending. The MFA migration bundle is
transactional and idempotent: the narrow command leaves Prisma history
untouched, and a later ordinary migration deploy can revisit and record the
same files after Gallery is approved. Supply the production URL only through the
deployment secret environment, review the complete dry-run digest, and freeze
both outputs mode `0400`:

```bash
: "${WABP_MFA_POSTGRES_DATABASE_URL:?load the private production URL from the deployment secret store}"
npm run prisma:migrate:topomare-mfa -- --mode dry-run \
  > /var/lib/topomare/wabp/mfa-migration/migration.plan.json
chmod 0400 /var/lib/topomare/wabp/mfa-migration/migration.plan.json
plan_sha="$(node -e '
  const value = JSON.parse(require("node:fs").readFileSync(process.argv[1], "utf8"));
  if (!/^[a-f0-9]{64}$/.test(value.planSha256 ?? "")) process.exit(64);
  process.stdout.write(value.planSha256);
' /var/lib/topomare/wabp/mfa-migration/migration.plan.json)"
npm run prisma:migrate:topomare-mfa -- --mode apply \
  --expected-plan-sha256 "$plan_sha" \
  > /var/lib/topomare/wabp/mfa-migration/migration.apply.json
chmod 0400 /var/lib/topomare/wabp/mfa-migration/migration.apply.json
unset WABP_MFA_POSTGRES_DATABASE_URL plan_sha
```

The command refuses partial tables, missing constraints/indexes, an unknown
purpose constraint, or state that changes after review. It binds both the
original receipt/rate migration and the additive password-recovery-purpose
migration into one reviewed digest, serializes the apply under a database
advisory lock, and emits a credential-free self-digested receipt only after an
exact post-read. Install
dedicated host files outside `PIWIGO_WABP_CONFIG_DIR` and configure only the
selected account env with a dedicated supplemental group and the three
host/container pairs. In production, reserve the dedicated `wabp-mfa`
supplemental GID `62009`, which is distinct from application GID `62003` and
`PIWIGO_WABP_CONFIG_GID`; install bearer and
fingerprint files as `root:<dedicated-gid>` mode `0440`. The selected bot alone
receives this supplemental group. The release producer must run as root so it
can install the receipt with the same ownership and mode (a local rehearsal
uses the invoking owner with the configured group):

The predeploy database gate is mandatory before applying the migration. Supply
`WABP_MFA_POSTGRES_TEST_DATABASE_URL` through the deployment secret environment
for a dedicated non-system test database, then run
`npm run test:topomare-mfa-postgres:predeploy`. That command fails when the URL
is absent; the normal unit suite may skip this isolated destructive-schema test.

```env
TOPOMARE_MFA_WHATSAPP_CONFIG_GID=62009
TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_HOST_FILE=/etc/topomare/wabp/mfa/account-a/bearer-token
TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_HOST_FILE=/etc/topomare/wabp/mfa/account-a/fingerprint-key
TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE=/etc/topomare/wabp/mfa/account-a/runtime-release-receipt.json
TOPOMARE_MFA_WHATSAPP_BEARER_TOKEN_FILE=/run/wabp-topomare-mfa/bearer-token
TOPOMARE_MFA_WHATSAPP_FINGERPRINT_KEY_FILE=/run/wabp-topomare-mfa/fingerprint-key
TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_FILE=/run/wabp-topomare-mfa/runtime-release-receipt.json
```

Create the receipt before runtime launch with the verified WABP release tool:

```text
python3 ops/release/image_manifest.py mfa-receipt \
  --manifest <reviewed-image-manifest.json> --manifest-sha256 <sha256:digest> \
  --mode production --repo-root <wabp-repository> --env-file <selected-account-env> \
  --delivery-url https://mfa-delivery.internal.topomare.de/v1/whatsapp/topomare-login-otp \
  --release-id <reviewed-release-id> --version <reviewed-deployment-semver> \
  --output /etc/topomare/wabp/mfa/account-a/runtime-release-receipt.json
```

`--version` is the independently reviewed WABP deployment release version bound
to the artifact, not the repository's `package.json` version. The output path
must exactly equal `TOPOMARE_MFA_WHATSAPP_RUNTIME_RECEIPT_HOST_FILE`, must not
already exist, and the producer verifies the receiver-only Compose mounts,
supplemental group, owner, group, and `0440` permissions. A production invocation
that cannot install `root:<dedicated-gid>` fails before launch. At runtime both
secret files and the receipt must retain that exact production owner; a local
rehearsal likewise requires all three files to retain the producer's invoking
owner. Changing only a mounted file's owner fails configuration or release
binding closed.

Topomare's operator-side release verifier uses a separate operator-owned
mode-`0400` receipt path. Install a byte-identical copy there; do not point that
verifier at the group-readable WABP runtime-mount inode or change the canonical
bytes.

The process revalidates this canonical private receipt at startup, on every
authenticated delivery before body parsing, and on the dedicated readiness GET:

```text
Host: wabp-runtime.loopback.topomare.de
GET /.well-known/topomare-mfa-runtime-readiness
```

The receipt's component evidence also binds the canonical
`topomare.wabp-piwigo-gallery-upload-only.v1` contract ID and SHA-256. The
runtime independently validates those values against the image-contained
Gallery boundary, so a receipt for a wider Piwigo account/authentication
surface fails startup and readiness closed. The no-store JSON response is
release-bound and contains only
`schemaVersion`, `kind`, `component`, `releaseReceiptSha256`, `artifactSha256`,
`configurationSha256`, and `componentEvidenceSha256`. A generic `/ready` 200 is
not release evidence. The mounted receipt's component evidence fixes request
schema 2, both purpose-bound delivery routes and idempotency formats, accepted
locales `pt-PT` and `en`, authorization mode, formats, 300-second expiry, 204
success, the exact delivery URLs, and the image-manifest digest.

Restart only the selected runtime. Validate through the Topomare release smoke
workflow with a non-production identity that the canonical route returns 204
and an identical replay produces no second WhatsApp send.

Rollback is narrow: first disable the gateway/Keycloak delivery binding, then
blank the receiver configuration GID and all six host/container path settings in that account env and
restart only that runtime. The endpoint becomes 404 and Keycloak fails delivery
closed. Leave the additive receipt/rate rows in place. Restoring the receiver
requires the exact prior stable fingerprint key and its artifact-derived
receipt; bearer copies must be rotated together on both sides. Fingerprint-key
rotation while durable rows exist is deliberately unsupported because it would
break historical dedupe and rate identity.
