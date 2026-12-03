# WhatsApp Web viewer sidecar

The browser runtime behind the console's WhatsApp Web window, as its own image
and service. Updating or rolling back Chromium here restarts neither the console
nor a bot. See [upstream-dependent components](../../docs/upstream-components.md).

A WABP release that contains this component no longer starts
`whatsapp-web-runtime` in production; other installs keep it. Never run both:
they share the control socket, `/dev/video71` and the browser profiles.

| File | Purpose |
| --- | --- |
| `Dockerfile` | Chromium and its helpers from one Debian snapshot. Build from the repository root. |
| `package.json`, `package-lock.json` | Puppeteer, the only npm dependency. |
| `compose.yaml` | The service: same isolation, volumes and network as the runtime inside WABP. |
| `topomare-wabp-web-viewer.service` | Starts with WABP and stops with it. A coordinated backup stops it too. |

## Cutover order

Each step needs the one before it, and a rehearsed rollback.

1. Build, sign and publish the viewer image, and install the host files below. Do not start the unit.
2. Activate the WABP release that no longer manages the runtime. `up` leaves the old container running.
3. Remove that container by its exact ID, then start `topomare-wabp-web-viewer.service`.
4. Remove `whatsapp-web-runtime` from WABP's `securityServices` with the signed profile transition.

Why this order: `topomare-wabp.service` checks its containers on start and reload
(`verify-containers --service wabp`), and the profile transition reloads it.

- The check refuses a selected service that the profile does not allow. Run step 4 before
  step 2 and the old release still selects the runtime, so the transition's reload fails.
- It also refuses a running service that the release does not select. So between steps 2
  and 3 a WABP start or reload (or a reboot) fails: keep that gap to minutes.
- It only looks at the `whatsapp-bot-platform` Compose project, so the sidecar (project
  `wabp-web-viewer`) never counts against it.

To roll back, in this order:

1. Put the profile entry back with the same transition. The release does not select the
   runtime, so its reload passes.
2. Stop `topomare-wabp-web-viewer.service`. The two runtimes share a socket, camera and
   profiles and must never run together.
3. Reactivate the previous WABP release, which starts the old runtime again.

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
