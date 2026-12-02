# Agent rules for the maintainers' production deployment

Read together with the repository's AGENTS.md. This file is kept only in the maintainers' private repository.

## Agent browser authentication

This section applies to the maintainers' production deployment (Topomare).

- Automated production browser acceptance uses the existing short-lived
  Topomare machine-E2E cohort provisioned in Keycloak and Topomare IAM. The
  compatibility usernames retain the `rockdev-e2e-*` prefix, but the
  commissioned grants are Topomare-wide and include the reviewed Chat Archive
  installation/scope and WABP operator-console role for the appropriate slot.
- On `strongsidecar`, role-specific browser credentials are private mode-0600
  JSON files below
  `/srv/topomare-private/rockdev-machine-e2e/credentials/<cohort>/`. Use the
  least-privileged active role needed by the journey; read the file only inside
  the private browser execution context and keep its password, TOTP seed,
  cookies, and tokens out of command arguments, URLs, logs, screenshots,
  traces, and receipts.
- The reviewed cohort launcher is
  `/opt/topomare/platform/current/ops/platform-runtime/scripts/rockdev-machine-e2e-host.mjs`;
  its runbook is
  `/opt/topomare/platform/current/ops/platform-runtime/ROCKDEV-MACHINE-E2E.md`.
  Cohort retirement disables the Keycloak users and grants and removes the
  private credential files.
