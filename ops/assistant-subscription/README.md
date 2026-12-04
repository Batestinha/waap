# Assistant subscription sidecar

Runs the official `codex` and `claude` clients for subscription accounts in the
assistant's account list, and holds their sign-ins. It is a standalone service
outside the signed WABP release.

## Install on the host

1. Create a token of at least 32 characters in two files with the same contents:
   - `/etc/topomare/wabp/assistant-subscription-token`, owned by uid 1000, mode
     0400, for the sidecar.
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

## Updating the clients

The Dockerfile pins the Node base by digest and both clients by version. After
changing them, check the image before it serves anyone:

    docker run --rm --entrypoint node -e ASSISTANT_SUBSCRIPTION_RUN_DIR=/home/node <image> /app/server.mjs --selftest

The self-test needs no token or account. For each client it runs the exact
command line the service uses and checks two things:

- the client documents every long option the service passes;
- signed out, the run fails as signed out (`subscription_signed_out`), not
  with a usage or configuration error.

Run it again in the running container after switching
(`docker exec <container> node /app/server.mjs --selftest`). To roll back,
put the previous digest back in `assistant-subscription.env` and restart the
unit. Keep the `data` volume as it is: refresh tokens rotate, so an older copy
of a sign-in no longer works.
