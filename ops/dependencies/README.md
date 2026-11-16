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

`renovate.json` enables upstream Baileys update PRs, including release candidates,
with a seven-day release age. Other dependencies are left for the wider Topomare
policy. This configuration requires Renovate to be installed/authorized for the
repository; committing the file alone does not start a bot.

The dependency qualification workflow applies patches, verifies their behavior,
typechecks WABP, and exercises the Baileys adapter tests. Automerge is disabled.
Make this workflow a required check before enabling unattended merges, and use
the existing guarded release path for production activation.

When a new upstream version changes patched code, review and refresh the patch
against that version. A version-label warning from patch-package is not evidence
of compatibility; the regression and WABP tests must pass. Remove individual
patch sections only after the unpatched upstream behavior passes their tests.
Keep the tests after retiring the final patch. Do not reintroduce a vendored
package or bypass a failed patch to make an update pass.
