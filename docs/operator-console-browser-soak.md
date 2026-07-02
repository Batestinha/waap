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

The default run lasts five minutes and visits every page declared by the private operator-console manifest on desktop and mobile viewports. The runner writes `report.json` and failure screenshots under `tmp/operator-console-browser-soak/<timestamp>/`.

## Configuration

- `OPERATOR_CONSOLE_SOAK_BASE_URL`: explicit console URL. If omitted, the runner starts at `http://localhost:3100`, reads `/api/settings`, and switches to the configured `launcher.publicOrigin` when it is reachable. This keeps browser POST requests on a trusted origin for CSRF checks.
- `OPERATOR_CONSOLE_ADMIN_TOKEN`: configured console token. If omitted, the runner uses the current launcher token from `/api/settings` when available, then falls back to the Docker dev token.
- `OPERATOR_CONSOLE_SOAK_AUTH_MODE`: `auto`, `browser`, or `api`. `auto` tries browser login and falls back to local API session creation when a loopback origin is intentionally untrusted.
- `OPERATOR_CONSOLE_SOAK_DURATION_MS`: total soak duration. A full desktop and mobile manifest pass always completes even if it exceeds this duration.
- `OPERATOR_CONSOLE_SOAK_PAGE_DWELL_MS`: delay after each page visit.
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
- unexpected browser console errors, request failures, and HTTP 4xx/5xx responses are absent

The soak is read-only. It does not invoke dangerous Docker lifecycle actions, reset data, remove volumes, or mutate operator-console state intentionally.
