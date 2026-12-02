# Operator Console Browser Soak

The browser soak drives the built operator console through Chromium with Puppeteer. It is intended for manual pre-handoff verification and longer unattended checks of metadata-driven console pages.

The runner was written for the maintainers' deployment. It waits for the console shell or a sign-in link to `/api/v1/auth/login`, which the Topomare and OpenID Connect sign-in providers show. It doesn't drive the local-accounts sign-in form.

For the dedicated read-only WABP machine browser check, Platform's
`monitor-run --profile wabp-monitor` supplies a separate OIDC browser identity.
The WABP server requires `WABP_MACHINE_READ_RUNTIME_BINDING_ID` to match one
reviewed runtime and serves that identity only GET projections: Access roles,
the WABS plugin catalog, and the settings pages of plugins that mark controls
`machineRead: true` (their labels and scalar values; Core API 0.3.48). The normal soak below uses an owner session;
the machine check uses the narrow Playwright probe and runner procedure in
Platform's `ops/platform-runtime/ROCKDEV-MACHINE-E2E.md`.
Set the optional pin in the named operator runtime descriptor used by the
release manager. Its value must equal that runtime's `RUNTIME_BINDING_ID`.
The canonical Compose file passes it to the operator-console container.
An omitted or empty pin disables the machine reader for older installations;
human access remains available.

## Command

Build and recreate the console first when validating operator-console changes:

```sh
docker compose up -d --build operator-console
```

Create a dedicated browser profile and complete the Topomare owner login in a
headed run:

```sh
OPERATOR_CONSOLE_SOAK_USER_DATA_DIR="$PWD/tmp/operator-console-browser-profile" \
  npm run operator-console:soak:browser:headed
```

The same profile can then be reused for unattended runs while its central
session remains valid:

```sh
OPERATOR_CONSOLE_SOAK_USER_DATA_DIR="$PWD/tmp/operator-console-browser-profile" \
  npm run operator-console:soak:browser
```

The dedicated profile contains central session material. Keep it private, do not
upload it as an artifact, and delete it when the verification is complete. The
default run lasts five minutes and visits every page declared by the protected
operator-console manifest on desktop and mobile viewports. During the first
manifest pass for each viewport it also runs a safe interaction crawl across
visible frontend controls. The runner writes `report.json` and failure
screenshots under `tmp/operator-console-browser-soak/<timestamp>/`.

## Configuration

- `OPERATOR_CONSOLE_SOAK_BASE_URL`: exact console origin. It defaults to the Topomare deployment's `https://wabp.topomare.de`; the console itself refuses origins it doesn't serve.
- `OPERATOR_CONSOLE_SOAK_HEADED`: `1` opens a visible browser (what `operator-console:soak:browser:headed` sets).
- `OPERATOR_CONSOLE_SOAK_REQUEST_TIMEOUT_MS`: per-request timeout.
- `OPERATOR_CONSOLE_SOAK_USER_DATA_DIR`: dedicated Chromium profile used to retain the session between headed and headless runs. There is no local-token or API-session fallback.
- `OPERATOR_CONSOLE_SOAK_LOGIN_TIMEOUT_MS`: maximum time allowed to complete the interactive Topomare login in a headed run. Defaults to five minutes.
- `OPERATOR_CONSOLE_SOAK_DURATION_MS`: total soak duration. A full desktop and mobile manifest pass always completes even if it exceeds this duration.
- `OPERATOR_CONSOLE_SOAK_PAGE_DWELL_MS`: delay after each page visit.
- `OPERATOR_CONSOLE_SOAK_INTERACTIONS`: `safe` or `off`. `safe` is the default and exercises controls while stubbing mutation requests in the browser. `off` preserves the older page-load-only behavior.
- `OPERATOR_CONSOLE_SOAK_INTERACTION_DELAY_MS`: bounded delay after each interaction. Defaults to `75`.
- `OPERATOR_CONSOLE_SOAK_DRIFT`: set to `1` to run the stale-frontend drift probe before the page loop.
- `OPERATOR_CONSOLE_SOAK_UI_DEPTH`: `standard` or `deep`. `deep` retries buttons that were skipped because transient overlays were open and walks multiple visible options for select controls.
- `OPERATOR_CONSOLE_SOAK_UI_OPTION_LIMIT`: maximum visible options to exercise for each select in `deep` mode. Defaults to `12`; set to `0` to remove the configured per-select limit while retaining the runner's internal safety cap.
- `OPERATOR_CONSOLE_SOAK_VIEWPORTS`: comma-separated subset of `desktop,mobile`.
- `OPERATOR_CONSOLE_SOAK_ARTIFACTS_DIR`: output directory.
- `PUPPETEER_EXECUTABLE_PATH`: explicit Chromium path.

## Coverage

The runner verifies:

- central Topomare owner session setup or reuse
- protected manifest page discovery
- desktop sidebar and mobile drawer shell behavior
- every declared page renders non-empty content without error/404 markers
- bounded viewport scrolling for the desktop navigation sidebar, mobile navigation drawer, workbench rails, log/output blocks, and long picker lists when those regions are rendered
- visible tabs, drawers, modals, text inputs, textareas, numeric fields, Ant Design selectors, native selectors, checkboxes, switches, radios, form submit buttons, action-runner selections, and in-page buttons
- deeper visible-option coverage with `OPERATOR_CONSOLE_SOAK_UI_DEPTH=deep`, including multiple select options and a residual pass for buttons initially skipped by open transient surfaces
- upload inputs when the rendered frontend exposes them; pages without upload inputs are recorded as skipped upload coverage
- frontend mutation paths without changing backend state, by responding to browser `POST`, `PUT`, `PATCH`, and `DELETE` requests under `/api/` with a soak stub response
- optional stale-tab deploy drift handling: with `OPERATOR_CONSOLE_SOAK_DRIFT=1`, the runner injects a fake old frontend build ID into one real frontend API request, verifies the backend marks the response stale, verifies the browser shows the update notification, clicks Refresh, and confirms the refreshed tab recovers without stale API responses
- unexpected browser console errors, request failures, and HTTP 4xx/5xx responses are absent

The safe interaction crawl is read-only from the backend's perspective. It deliberately skips logout, external navigation, export/download, browser-reload, and clipboard-only controls, and records those skips in the report. It does not invoke dangerous Docker lifecycle actions, reset data, remove volumes, or intentionally mutate operator-console state.

Deep UI coverage is still bounded to the UI that is rendered from the current database/runtime state. It does not invent unavailable accounts, groups, plugin packages, upload inputs, or live WhatsApp side effects.

The scroll layout probe temporarily adds overflow content to expected bounded regions and uses browser wheel input to verify the region consumes scroll independently from the top-level page. Results are written to `layout.checks`; failures are written to `layout.failures`.

The drift probe uses request-header injection instead of rebuilding the container mid-run. That keeps the check deterministic and still exercises the same backend/client contract used by a real stale browser tab: the frontend build ID request header, the stale response header, the persistent update notification, and the refresh recovery path.

The versioned probe is `scripts/operator-console-machine-browser.mjs`. Use
the Platform runner's `monitor-run --profile wabp-monitor` with the approved
Playwright 1.63.0 browser image and matching `playwright-core` package. Mount
the probe and its dependency read-only, the runner's `{machine-credentials}`
directory read-only at `/run/machine-credentials`, and a fresh private output
directory at `/out`. Mount `/run/private` as a private tmpfs and run
`/bin/sh /probe/operator-console-machine-browser-entry.sh` in the host's light
work lane after pressure admission. The entry point copies only the WABP reader
credential into the tmpfs and starts Chromium as the unprivileged `pwuser`.
The runner validates the selected machine grant before supplying its credential
directory. Removing the container discards the credential copy and browser home.

The probe completes the regular tenant sign-in and TOTP challenge. It allows
only GET requests to WABP, checks the restricted session and one denied read,
then loads the role list and plugin catalog at desktop and phone widths.
Inspect the four screenshots and `report.json` in the output directory.
