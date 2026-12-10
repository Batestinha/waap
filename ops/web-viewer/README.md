# WhatsApp Web viewer sidecar

The browser runtime behind the console's WhatsApp Web window, as its own image
and service. Updating or rolling back Chromium here restarts neither the console
nor a bot. See [upstream-dependent components](../../docs/upstream-components.md).

A WABP release that contains this component no longer starts
`whatsapp-web-runtime` in production; other installs keep it. Never run both:
they share the control socket, `/dev/video71` and the browser profiles.

Since protocol 2 the image also carries the engine (`engine.mjs`): the WhatsApp Web
page code (compact layout, input, files, clipboard) and the live compatibility
journeys, bundled from the WABP sources listed in `context.txt`. A page fix then
ships as a viewer release. The console keeps every decision about people and
accounts and talks to the engine over [the viewer protocol](../../packages/web-viewer-protocol/README.md).
A console uses protocol 2 whenever the running viewer offers it, so reactivating an
older viewer switches it back to driving the page itself.

| File | Purpose |
| --- | --- |
| `Dockerfile` | Chromium and its helpers from one Debian snapshot. Build from the repository root. |
| `package.json`, `package-lock.json` | Puppeteer at run time. esbuild, zod and whatsapp-web.js (its injected helpers) only to bundle the engine, at the console's versions. |
| `context.txt` | The WABP sources the engine is bundled from; the release tool copies exactly these. |
| `compose.yaml` | The service: same isolation, volumes and network as the runtime inside WABP. |
| `topomare-wabp-web-viewer.service` | Starts with WABP and stops with it. A coordinated backup stops it too. |

## Cutover order

Each step needs the one before it.

1. Build, sign and publish the viewer image, and install the host files below. Do not start the unit.
2. Activate the WABP release that keeps `whatsapp-web-runtime` behind its own profile. `up`
   leaves the old container running.
3. Remove that container by its exact ID, then start and enable `topomare-wabp-web-viewer.service`.

The signed host profile does not change. A WABP release requires WABP's `securityServices`
to equal the release's own service set, and the platform renders the security overlay from
it. So the runtime stays in both, defined but not selected.

`topomare-wabp.service` checks its containers on start and reload
(`verify-containers --service wabp`):
- It refuses a running service that the release does not select. Between steps 2 and 3,
  a WABP start or reload (or a reboot) fails, so keep that gap to minutes.
- It only looks at the `whatsapp-bot-platform` Compose project, so the sidecar (project
  `wabp-web-viewer`) never counts against it.

To roll back:

1. Stop and disable `topomare-wabp-web-viewer.service`. The two runtimes share a socket,
   camera and profiles and must never run together.
2. Either start the old runtime by its profile for the moment (`docker compose ... --profile
   whatsapp-web-runtime up -d --no-build --pull never whatsapp-web-runtime` with the unit's
   files and env files, from `/opt/topomare/wabp/current`), or reactivate the previous WABP
   release. Only the reactivation survives a WABP reload: verify-containers refuses a
   running service that the release does not select.

## Host files

`/etc/topomare/wabp/web-viewer/compose.yaml` is a copy of `compose.yaml`.
`/etc/topomare/wabp/web-viewer.env` selects the version:

    WEB_VIEWER_IMAGE=<registry>/<name>@sha256:<digest>
    WEB_VIEWER_REVISION=<component revision>
    WABP_WEB_VIDEO_GID=44

The unit file must be a real file on the root disk, not a link into
`/opt/topomare` or `/etc/topomare`: those are mounted after systemd reads its
units, so a linked unit is missing after a reboot.

The console reads the revision and Chromium version from `GET /hello` on the
control socket, and reruns the live journeys when either changes.

## How many browsers

The viewer runs one Chromium per open WhatsApp Web window, plus one for a compatibility check.
`WEB_VIEWER_MAX_BROWSERS` (default 2) caps them all together. The console's
`WABP_WHATSAPP_WEB_WINDOWS` (default 1) must stay one below it. A browser beyond the cap is
refused with "Every viewer browser is in use", and a profile already open with "Browser profile is
in use".

With a primary device that shows its display in the console, this viewer is the Native UI's
Linked device. It takes the windows that cannot use Primary, the device's display, at that moment:
another account is on it, or another operator acts there (see `ops/primary-device/README.md`).
So a browser runs only while Primary is taken. This viewer stays even when every account is on the
device.

**Memory.** One WhatsApp Web session filled the container's 2 GiB limit within a minute
(strongsidecar, 12-06), mostly page cache. Measure before raising the caps, and raise `mem_limit`
and `memswap_limit` in `compose.yaml` with them.
