# Operator Console Central Authentication

The WABP operator console implements the Topomare operator-console v1 session
contract introduced by Topomare platform commit `4973fcb` (equivalent contract
commit `3dd7104`). The canonical browser origin is fixed at
`https://wabpconsole.topomare.de`. One exact preconfigured
`https://*.ts.net` origin is supported as an alternate; it does not replace the
canonical origin.

## Authorization boundary

Every WABP console/data `/api` request requires a host-bound
`__Host-topomare-session` cookie. The only orchestration exceptions are the
three exact login/callback/logout routes described below; they are a narrow
transport to central authentication, not an alternate WABP principal. WABP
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
`503`. WABP does not cache the projection and has no local authentication
fallback.

Mutation requests also require the exact request `Origin`, a same-origin Fetch
Metadata value when supplied, and an `x-topomare-csrf` header equal to the
`__Host-topomare-csrf` cookie. All browser hosts are matched exactly; forwarded
ports, sibling domains, and dynamically discovered Tailscale names are
rejected.

## Required configuration

```env
TOPOMARE_OPERATOR_CONSOLE_ORIGIN=https://wabpconsole.topomare.de
TOPOMARE_OPERATOR_CONSOLE_TAILSCALE_ORIGIN=https://wa-bot-operator-console.example.ts.net
TOPOMARE_OPERATOR_CONSOLE_OWNER_USER_ID=<sole owner UUID>
TOPOMARE_OPERATOR_CONSOLE_SESSION_URL=https://<central-api>/v1/integrations/operator-console/session
TOPOMARE_OPERATOR_CONSOLE_SESSION_TIMEOUT_MS=3000
TOPOMARE_OPERATOR_CONSOLE_AUTH_BROKER_TIMEOUT_MS=15000
```

The central API must register both browser origins under the same
`operator-console` application and exact-owner policy. The session endpoint URL
may use a separate internal API hostname, but its ingress must route requests
whose HTTP `Host` is either configured browser hostname. TLS is validated
against the hostname in `TOPOMARE_OPERATOR_CONSOLE_SESSION_URL`.

## Gateway routing

WABP brokers only the three central browser-auth routes listed below. It sends
them to the central API origin derived from
`TOPOMARE_OPERATOR_CONSOLE_SESSION_URL`, while retaining the exact canonical or
Tailscale browser host that selected the central application. The broker never
forwards `Authorization`, arbitrary cookies, or a browser request body. It
forwards only the route-specific Topomare login/session/CSRF cookies, and it
accepts only the central secure host-only cookies and response shape required
for that step.

| WABP browser path | Central path |
| --- | --- |
| `GET /api/v1/auth/login` | `GET /v1/auth/login` |
| `GET /api/v1/auth/callback` | `GET /v1/auth/callback` |
| `POST /api/v1/auth/logout` | `POST /v1/auth/logout` |

This broker is required for the alternate path: Tailscale Serve may continue
to target WABP on port 3100 directly, and the complete login, callback, session,
and logout flow remains available without traversing the public gateway.

Public gateway rules are ordered. First, route the exact machine callback
`POST /integrations/piwigo/album-upload-observed` to the intended WABP account
runtime through its explicit loopback `ACCOUNT_RUNTIME_HOST_PORT`, preserving
its dedicated RS256 `Authorization` header. That route is
not an operator-console browser endpoint and must not enter the console server
or central browser-session middleware.

Next, route the canonical browser host, including the three browser-auth paths,
to the WABP operator console. An installation may instead rewrite and proxy
those exact three paths directly to their central paths, but it must preserve
the browser `Host`, query string, method, route-specific cookies, `Origin`, and
CSRF header and must behave identically to the broker. Do not expose a
query-token, bearer-token, proxy authentication, or anonymous
manifest/settings exception. The gateway must not rewrite the browser host to
the local WABP bind address.

The previous tokenized calendar feed is not exempt from this boundary. Its
external-publication runtime and controls are removed, and external subscriptions
remain unavailable until a separate scoped machine capability is designed; do
not route that feed around central owner authorization. Owner-only local export
and configured outbound publication remain available.

## Cutover and verification

Before routing browser traffic, verify that the central owner account is
active and holds `app.launch` plus `operator_console.full`, the two registered
origins exactly match WABP configuration, and the central callback URI exists
for each host. Then verify on both origins:

1. an unauthenticated API request returns `401`;
2. owner login returns to the same origin and the protected manifest loads;
3. a mutation succeeds only with the central CSRF cookie/header pair;
4. logout revokes the central session;
5. a different user, wrong-host replay, missing permission, and unavailable
   central projection all fail closed;
6. Tailscale Serve reports the preconfigured alternate hostname exactly.

The loopback-published container port is an upstream transport only. Its host
header is not an accepted browser origin. DNS, certificates, gateway routing,
and production deployment are separate operational changes from the WABP
code rollout.

For the production port plan, central Topomare owns host loopback `3200`, the
WABP console owns host loopback `3100`, and the intended Gallery callback
account runtime owns host loopback `3220`. Its container-internal `APP_PORT`
may remain `3200`; set `ACCOUNT_RUNTIME_HOST_PORT=3220` and
`APP_BASE_URL=http://host.docker.internal:3220` together when preparing that
runtime's release env. Do not publish either listener on a non-loopback host.
