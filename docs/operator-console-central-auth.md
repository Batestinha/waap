# Operator console sign-in

The console signs operators in through one provider, chosen with
`WABP_CONSOLE_AUTH_PROVIDER`. Without that setting, a configured
`TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID` selects `topomare-session`, so
existing deployments keep their sign-in; otherwise the console uses `local`.

| Provider | Sign-in | Where it is set up |
| --- | --- | --- |
| `local` (default) | The console's own accounts: scrypt password hashes, database sessions, and a setup code in the console log for the first owner. | The [README](../README.md#signing-in); reset a password with `localAccountCli.js reset-password`. |
| `oidc` | Any OpenID Connect provider (Keycloak, Authentik, Authelia, Entra ID, Google...). | Below. |
| `topomare-session` | Topomare's central session service, used by the maintainers' production deployment. | The rest of this page. |

All three serve `GET /api/v1/auth/provider`, which says which provider is
active, and sign out with `POST /api/v1/auth/logout`.
The code lives in `src/platform/operatorConsole` (`authProvider.ts`,
`authFactory.ts`, `localAuth.ts`, `oidcAuth.ts` and `auth.ts`).

## OpenID Connect

Register `<console origin>/api/v1/auth/callback` as a redirect URI at your
identity provider, then set:

```env
WABP_CONSOLE_AUTH_PROVIDER=oidc
WABP_OIDC_ISSUER=https://id.example.org/realms/club
WABP_OIDC_CLIENT_ID=wabp
WABP_OIDC_CLIENT_SECRET_FILE=/run/secrets/wabp-oidc   # or WABP_OIDC_CLIENT_SECRET
# Who may operate the console. Set at least one; any match admits.
WABP_CONSOLE_OIDC_ALLOWED_EMAILS=you@example.org
# WABP_CONSOLE_OIDC_ALLOWED_GROUPS=wabp-operators
# WABP_CONSOLE_OIDC_ALLOWED_SUBJECTS=...
```

Optional settings:

- `WABP_OIDC_SCOPES` (default `openid profile email`);
- `WABP_OIDC_LABEL`, the sign-in button's name (default: the issuer's host
  name).

The console refuses to start the `oidc` provider without at least one allow
list.

## Topomare central session

The rest of this page applies only to the `topomare-session` provider.

The WAAP operator console implements the Topomare operator-console v1 session
contract introduced by Topomare platform commit `4973fcb` (equivalent contract
commit `3dd7104`). In that deployment the browser origin is fixed at
`https://waap.topomare.de`, and alternate browser hosts are not accepted. The signed release manifest and
account delivery receipts must both be prepared with that exact origin before
switching the running console.

### Authorization boundary

With this provider, every WAAP console/data `/api` request requires a host-bound
`__Host-topomare-session` cookie. The only orchestration exceptions are the
three exact login/callback/logout routes described below; they are a narrow
transport to central authentication, not an alternate WAAP principal. WAAP
forwards only the session cookie to the configured central session projection
endpoint and sets the upstream `Host` header to the exact browser host. The
response must be `Cache-Control: no-store` and match the strict v1 projection:

- `applicationKey` is `operator-console`;
- `origin` is the exact request origin;
- `topomareUserId` is the configured sole owner UUID;
- `accountStatus` is `ACTIVE`;
- both `permissions.launch` and `permissions.full` are `true`.

An absent or centrally rejected session returns `401`. A timeout, invalid
projection, owner/origin mismatch, or weakened permission projection returns
`503`. WAAP does not cache the projection and has no local authentication
fallback.

Mutation requests also require the exact request `Origin`, a same-origin Fetch
Metadata value when supplied, and an `x-topomare-csrf` header equal to the
`__Host-topomare-csrf` cookie. All browser hosts are matched exactly; forwarded
ports, sibling domains, and dynamically discovered Tailscale names are
rejected.

### Required configuration

```env
TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://waap.topomare.de
TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID=<sole owner UUID>
TOPOMARE_OPERATOR_CONSOLE_SESSION_URL=http://topomare-central-api:3200/v1/integrations/operator-console/session
TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS=3000
TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS=15000
```

The central API must register the canonical browser origin under the same
`operator-console` application and exact-owner policy. The session endpoint is
pinned to the exact `topomare-central-api` alias, port 3200, and projection path
on the external, internal-only `topomare-browser-control` Docker network. Only
the WAAP operator-console service joins that network from this Compose project;
PostgreSQL, Redis, bots, and workers do not. Plain HTTP exists only on this
container-to-container control network. The browser origin and every
login/callback redirect remain exact HTTPS origins, and WAAP overwrites the
upstream `Host` with the browser host selected by the request.

### Gateway routing

The public and private gateway does not proxy directly to the container port.
Install `ops/release/topomare-operator-runtime.mjs` as the immutable
`topomare-operator-runtime` artifact in a root-owned release directory, together
with its exact non-secret `runtime.json`, authority manifest, and derived
release receipt. The companion systemd unit runs it as the reviewed Topomare
Operator UID/GID on `127.0.0.1:3214`. On every request it reopens those files,
validates their metadata and digests, and proxies only the canonical browser
host to the console on `127.0.0.1:3100`. Its separate exact-Host readiness
route additionally requires the console's `/health` contract. Unknown hosts,
ambiguous Host headers, changed release files, and unavailable upstreams fail
closed.

The production Compose overlay maps the host-selected Piwigo configuration
directory to `/run/piwigo-wabp` and sets that fixed container path in every
repository-owned process. The bot and console read the bot bridge token only from the exact
`/run/piwigo-wabp/wabp-bot-admin-token.txt` private file; the direct token
environment variable is forced empty. The selected account runtime must use its unique
`WABP_BOT_NETWORK_ALIAS` and container-internal `APP_PORT` in `APP_BASE_URL`;
the console and bot communicate only over the shared private integration
network. A host-gateway URL is a stale development configuration and is not an
accepted production bridge.

WAAP brokers only the three central browser-auth routes listed below. It sends
them to the central API origin derived from
`TOPOMARE_OPERATOR_CONSOLE_SESSION_URL`, while retaining the exact canonical
browser host that selected the central application. The broker never
forwards `Authorization`, arbitrary cookies, or a browser request body. It
forwards only the route-specific Topomare login/session/CSRF cookies, and it
accepts only the central secure host-only cookies and response shape required
for that step.

| WAAP browser path | Central path |
| --- | --- |
| `GET /api/v1/auth/login` | `GET /v1/auth/login` |
| `GET /api/v1/auth/callback` | `GET /v1/auth/callback` |
| `POST /api/v1/auth/logout` | `POST /v1/auth/logout` |

Public gateway rules are ordered. First, route the exact machine callback
`POST /integrations/piwigo/album-upload-observed` to the intended WAAP account
runtime through its explicit loopback `ACCOUNT_RUNTIME_HOST_PORT`, preserving
its dedicated RS256 `Authorization` header. That route is
not an operator-console browser endpoint and must not enter the console server
or central browser-session middleware.

Next, route the canonical browser host, including the three browser-auth paths,
to the WAAP operator console. The public gateway must not bypass that broker or
expose Central's internal paths. Do not expose a query-token, bearer-token,
proxy authentication, or anonymous manifest/settings exception. The gateway
must not rewrite the browser host to the local WAAP bind address.

The previous tokenized calendar feed is not exempt from this boundary. Its
external-publication runtime and controls are removed, and external subscriptions
remain unavailable until a separate scoped machine capability is designed; do
not route that feed around central owner authorization. Owner-only local export
and configured outbound publication remain available.

### Cutover and verification

Before starting the candidate console, verify that the Central runtime created
the internal `topomare-browser-control` network and its API owns only the exact
`topomare-central-api` alias there. Before routing browser traffic, verify that the central owner account is
active and holds `app.launch` plus `operator_console.full`, the registered
origin exactly matches WAAP configuration, and the central callback URI exists
for that host. Then verify on the canonical origin:

1. an unauthenticated API request returns `401`;
2. owner login returns to the same origin and the protected manifest loads;
3. a mutation succeeds only with the central CSRF cookie/header pair;
4. logout revokes the central session;
5. a different user, wrong-host replay, missing permission, and unavailable
   central projection all fail closed;
6. legacy Tailscale and other alternate hosts are rejected.

The loopback-published container port is an upstream transport only. Its host
header is not an accepted browser origin. DNS, certificates, gateway routing,
and production deployment are separate operational changes from the WAAP
code rollout.

For the production port plan, central Topomare owns host loopback `3200`, the
WAAP console owns host loopback `3100`, and the intended Gallery callback
account runtime owns host loopback `3220`. Its container-internal `APP_PORT`
may remain `3200`; set `ACCOUNT_RUNTIME_HOST_PORT=3220` and
give the runtime a unique shared-network alias, for example
`WABP_BOT_NETWORK_ALIAS=wabp-gallery-callback-bot` with
`APP_BASE_URL=http://wabp-gallery-callback-bot:3200`, when preparing that
runtime's release env. The published `3220` port is only for the containerized
gateway; production operator/runtime communication never uses a host gateway.
Do not publish either listener on a non-loopback host.
