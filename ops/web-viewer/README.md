# WhatsApp Web viewer sidecar

The browser runtime behind the console's WhatsApp Web window, as its own image
and service. Updating or rolling back Chromium here restarts neither the console
nor a bot. See [upstream-dependent components](../../docs/upstream-components.md).

**Status: not in production yet.** The runtime inside the WABP release
(`whatsapp-web-runtime` in `docker-compose.yml`) is still the live one. Never run
both: they share the control socket, `/dev/video71` and the browser profiles.

| File | Purpose |
| --- | --- |
| `Dockerfile` | Chromium and its helpers from one Debian snapshot. Build from the repository root. |
| `package.json`, `package-lock.json` | Puppeteer, the only npm dependency. |
| `compose.yaml` | The service: same isolation, volumes and network as the runtime inside WABP. |
| `topomare-wabp-web-viewer.service` | Starts with WABP and stops with it. A coordinated backup stops it too. |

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
