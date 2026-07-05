# Operator Console Browser Soak

The browser soak drives the built operator console through Chromium with Puppeteer. It is intended for manual pre-handoff verification and longer unattended checks of metadata-driven console pages.

## Command

Build and recreate the console first when validating operator-console changes:

```sh
docker compose up -d --build operator-console
```

Then run the soak:

```sh
npm run operator-console:soak:browser
```

For a headed browser:

```sh
npm run operator-console:soak:browser:headed
```

The default run lasts five minutes and visits every page declared by the private operator-console manifest on desktop and mobile viewports. During the first manifest pass for each viewport it also runs a safe interaction crawl across visible frontend controls. The runner writes `report.json` and failure screenshots under `tmp/operator-console-browser-soak/<timestamp>/`.

## Configuration

- `OPERATOR_CONSOLE_SOAK_BASE_URL`: explicit console URL. If omitted, the runner starts at `http://localhost:3100`, reads `/api/settings`, and switches to the configured `launcher.publicOrigin` when it is reachable. This keeps browser POST requests on a trusted origin for CSRF checks.
- `OPERATOR_CONSOLE_ADMIN_TOKEN`: configured console token. If omitted, the runner uses the current launcher token from `/api/settings` when available, then falls back to the Docker dev token.
- `OPERATOR_CONSOLE_SOAK_AUTH_MODE`: `auto`, `browser`, or `api`. `auto` tries browser login and falls back to local API session creation when a loopback origin is intentionally untrusted.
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

- invalid token rejection
- authenticated browser session setup
- private manifest page discovery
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
