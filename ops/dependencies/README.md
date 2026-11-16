# Upstream dependencies with maintained patches

WABP installs `@whiskeysockets/baileys` from npm with its registry integrity in
`package-lock.json`. `npm ci` applies the checked-in `patch-package` patch and
runs offline regression checks. The Dockerfile copies both inputs before the
dependency install. A patch failure or behavioral regression fails installation.
Do not use `--ignore-scripts` for release qualification without subsequently
running `npm run postinstall`.

The initial upstream baseline is `7.0.0-rc14` (upstream Git commit
`7e7b0757e3f9f3c7789fb1cfd2f241d5002a199a`). The patch replaces the former
`vendor/baileys/whiskeysockets-baileys-7.0.0-rc13.tgz`, Git blob
`e5f77238bdb9b6f3ab4944ea3502a97bbcf01e18`, introduced by WABP commit
`880516518a5d34f0a183b65c98c0c8db75b87c34`.

The retained differences are:

- Wait for WhatsApp's pairing-code IQ acknowledgement and require its pairing
  reference; preserve notification and timeout options used by the adapter.
- Preserve the passkey notification/Shortcake flow, external signer boundary,
  pairing events, and the corresponding TypeScript declarations.
- Preserve robust WhatsApp version parsing, bounded fetching and a cache that
  does not downgrade a last-known-good version.

The upstream rc14 protocol version and other upstream fixes remain intact.
Generated declarations and source maps accompany the behavior they describe.
The tests use the installed package with controlled network collaborators;
they never pair a live account or send WhatsApp messages.

## Updates

`.github/dependabot.yml` enables weekly update PRs for npm, Go modules, Docker
base images, and GitHub Actions with a seven-day cooldown. Baileys and
patch-package receive separate PRs; other compatible npm changes are grouped.
The current Baileys release candidate remains an upstream npm dependency.
First-party contract archives and the patched whatsmeow module stay under
their existing release/provenance process. They are not registry dependencies.

Dependabot is GitHub's built-in updater and runs when this configuration reaches
the default branch. Its update jobs do not consume billed Actions minutes;
ordinary PR qualification workflows remain subject to the account's CI limits.
The active development and deployment branch is `main`.

The dependency qualification workflow applies patches, verifies their behavior,
typechecks WABP, and exercises the Baileys adapter tests. No automerge or
automatic deployment is enabled. Review successful qualification before merge
and use the existing guarded release path for production activation. Private
repository branch protection is unavailable on the account's current plan;
there is no claim that GitHub enforces a required check. Do not enable unattended
merges until that enforcement and a working CI runner are commissioned.

When a new upstream version changes patched code, review and refresh the patch
against that version. A version-label warning from patch-package is not evidence
of compatibility; the regression and WABP tests must pass. Remove individual
patch sections only after the unpatched upstream behavior passes their tests.
Keep the tests after retiring the final patch. Do not reintroduce a vendored
package or bypass a failed patch to make an update pass.
