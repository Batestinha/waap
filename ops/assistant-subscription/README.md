# Assistant subscription sidecar

Runs the official `codex` and `claude` clients for subscription accounts in the
assistant's account list, and holds their sign-ins. It is a standalone service
outside the signed WABP release.

## Install on the host

1. Create a token of at least 32 characters in two files with the same contents:
   - `/etc/topomare/wabp/assistant-subscription-token`, root-owned, mode 0444 or
     readable by uid 1000, for the sidecar.
   - `assistant-subscription-token` in the volume mounted at `/run/piwigo-wabp`,
     mode 0440, root and the group the other files there use, for WABP.
2. Build the image from this directory and push it to the local registry.
3. Copy `compose.yaml` to `/etc/topomare/wabp/assistant-subscription/` and the
   unit to `/etc/systemd/system/`.
4. Write `/etc/topomare/wabp/assistant-subscription.env` with
   `ASSISTANT_SUBSCRIPTION_IMAGE=<digest>` and
   `ASSISTANT_SUBSCRIPTION_TOKEN_HOST_FILE=/etc/topomare/wabp/assistant-subscription-token`.
5. `systemctl enable --now topomare-wabp-assistant-subscription`.

If the sidecar is absent, subscription accounts fail and the assistant moves on
to the next account.

## Sign-ins

Sign-ins are in the `data` volume, which WABP's coordinated backup does not
cover. Losing it means signing in again from the console. Sign in separately
from Rockingest and never copy its credentials, because refresh tokens rotate.
