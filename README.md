# WAAP — Platform for WhatsApp Automation

WAAP is a self-hosted platform for running bots. A bot can keep notes in
WhatsApp’s Message yourself chat, answer private messages, manage a
community or run a scheduled integration without a WhatsApp account.
You choose what it does in the operator console. Install additional
plugins from [WAAPS](https://github.com/Batestinha/waaps).

Read the [domain model](docs/domain-model.md) and
[run a bot without groups](docs/independent-plugins.md).

WAAP needs no website, domain or external login service. It works on a home
server reached only from your own network or over Tailscale, and it can also
sit behind a reverse proxy, or connect to infrastructure you already run.

> [!WARNING]
> **WhatsApp may restrict or ban accounts used this way.** WAAP talks to
> WhatsApp through [whatsmeow](https://github.com/tulir/whatsmeow) (and, for a
> few features, WhatsApp Web), which are unofficial clients. WhatsApp's terms
> do not allow automated or unofficial clients. Sending many private messages
> in a short time, especially to people who never wrote to the account, can get
> the number restricted for 24 hours or banned.
>
> - Use a dedicated number for each bot, never your personal one.
> - Expect that a number can be lost.
> - WAAP deliberately has no ban evasion, anti-detection or bulk-messaging
>   features, and it paces private messages, but that lowers the risk rather
>   than removing it.

## Quick start

On Linux x86-64, sign in with GitHub CLI as a user with access to the private
WAAP release and GHCR image. Allow about 4 GB of free memory for the console
and one bot. The installer uses your local Docker Engine and Compose, and can
install missing components on Ubuntu, Debian, Fedora, RHEL and its AlmaLinux and Rocky Linux derivatives.

```bash
bash -o pipefail -c 'gh release download -R Batestinha/waap -p install.sh -O- | bash'
```

The installer prints the console URL, owner setup code and installation directory
(default `~/.local/share/waap`). Run it again to resume the same release. A
private image pull may prompt for a GitHub token with `read:packages`.

1. Open the printed URL (normally <http://localhost:3100/login>).
2. Create the owner account with the printed setup code. The code changes
   every time the console restarts, until an owner exists.
3. In the console, connect a WhatsApp account. Scan the QR code from the phone
   that holds the bot's number: **WhatsApp → Settings → Linked devices**.
4. Add the bot's groups or community, then install plugins from the
   **Plugins** page.

PostgreSQL, Redis, SearXNG, the console and a small lifecycle service run in
Compose, and each linked account gets its own bot container. Database migrations
run when the console starts.

For plugin changes without a WhatsApp disconnect, see
[replaceable plugin workers](docs/plugin-workers.md) and its per-account rollout instructions.

SearXNG provides the default backend for the assistant's web search on a fresh
install. Its HTTP service is reachable only over the installation's Docker
network. Enable **Web search** in the assistant settings for each scope that
should be able to search. SearXNG sends search terms to its configured public
search engines. An existing search-provider selection or Brave key still takes
precedence.

### Reaching the console from other machines

By default the console listens on this machine only (`127.0.0.1:3100`) and
accepts the addresses `http://localhost:3100` and `http://127.0.0.1:3100`. To
open it from elsewhere, create a `.env` file next to `docker-compose.yml`. For
example, for a LAN address:

```dotenv
OPERATOR_CONSOLE_PUBLISH_IP=192.168.1.20
WAAP_CONSOLE_PUBLIC_ORIGINS=http://192.168.1.20:3100
```

Then run `docker compose up -d` again. List every address you will type in the
browser in `WAAP_CONSOLE_PUBLIC_ORIGINS`, separated by commas. Requests for any
other host name are refused.

- **Tailscale:** publish on the machine's Tailscale address, or put
  `tailscale serve` in front of `127.0.0.1:3100` to get HTTPS on your
  `*.ts.net` name. Being on your tailnet does not sign anyone in: the console
  still asks for its own password.
- **Reverse proxy:** terminate HTTPS in the proxy, forward to `127.0.0.1:3100`
  with the original `Host` header, and list the public `https://` origin.

On `https://` origins the console sets `Secure` cookies; on plain `http://` it
can't. Prefer HTTPS for anything beyond your own machine.

### Signing in

The console has its own accounts by default:

- Passwords are hashed with scrypt.
- Sessions expire after 7 idle days or 30 days in total.
- Changing a password signs out every other browser.

If you forget the password, reset it from the server:

```bash
docker compose exec -T operator-console \
  node dist/src/platform/operatorConsole/localAccountCli.js reset-password <username> <<< 'a new long password'
```

Sign-in is pluggable (`WAAP_CONSOLE_AUTH_PROVIDER`). To sign operators in
through your own identity provider (Keycloak, Authentik, Authelia, Entra ID,
Google...) instead, register `<console origin>/api/v1/auth/callback` as a
redirect URI there and set:

```dotenv
WAAP_CONSOLE_AUTH_PROVIDER=oidc
WAAP_OIDC_ISSUER=https://id.example.org/realms/club
WAAP_OIDC_CLIENT_ID=waap
WAAP_OIDC_CLIENT_SECRET=...
# Who may operate the console (at least one; any match admits):
WAAP_CONSOLE_OIDC_ALLOWED_EMAILS=you@example.org
# WAAP_CONSOLE_OIDC_ALLOWED_GROUPS=waap-operators
# WAAP_CONSOLE_OIDC_ALLOWED_SUBJECTS=...
```

### Member chat archive site (optional)

With the Chat Archive plugin, WAAP can serve its own website where community
members read the chats they belong to:

```dotenv
WAAP_ARCHIVE_PUBLIC_URL=https://archive.example.org   # or http://192.168.1.20:3101 on a LAN
WAAP_ARCHIVE_PUBLISH_IP=0.0.0.0                       # publish port 3101 beyond this machine
```

- Members send `/chatarchive` to the bot in WhatsApp. It replies with a
  personal sign-in link that works once, for 15 minutes.
- The site shows what the archive rules allow that member to see; operators
  manage those rules in the console.
- If you set the `WAAP_OIDC_*` settings above, a signed-in member can also
  connect their account at your identity provider and sign in with it next
  time. Register `<archive origin>/auth/oidc/callback` for that.
- The site runs in the console container on port 3101, with its own cookies.
  Put HTTPS in front of it (a reverse proxy, or `tailscale serve`) for
  anything beyond your own network.

### Backups

New standalone installations use Docker volumes prefixed `waap_`. Existing installations keep their original volume prefix, usually `whatsapp-bot-platform_`. Back up all of the following together.

- the database;
- WhatsApp sessions;
- media and plugins;
- the `instance-data` volume, which holds the key that encrypts
  stored credentials.

**Back up the instance-data volume together with the database.** Without the
key, stored credentials can't be read. To use your own key instead, set
`SECRET_ENCRYPTION_KEY` in `.env` before the first start.

### Managing the installation

In the printed installation directory, run `docker compose -p waap --env-file .waap-image.env ps`
to inspect the pinned release. When using a custom `.env`, pass `--env-file .env`
before `--env-file .waap-image.env`. On an earlier installation, use the existing project and `.wabp-image.env` instead. Back up your data before changing versions.

Standalone Compose accepts `WAAP_*` environment variables for the platform and `WAAPS_*` for the store. Existing `WABP_*` and `WABS_*` settings remain valid. Set only one spelling per option.

For a source installation, clone this repository and run `docker compose up -d --build`.
Update a source installation with `git pull` followed by the same Compose command.

Running bots are not restarted by the update. Restart them from the console
when it suits you.

### Statistics

Open **Operations → History → Statistics** for the selected account. Full operators can also
choose a crew or all accounts. Production, Fixtures and Unclassified each have
separate counts. Mark a dedicated fixture account or configure its unique fixture
group in the WhatsApp Web session information. Test programs that use the live
schema should set `WABP_STATISTICS_FIXTURE=true` before opening their Prisma
client, or set the PostgreSQL session setting `wabp.statistics_origin` to
`fixture`. Historical records with unknown provenance appear under Unclassified.

## How it fits together

```text
browser ──> operator console ──> lifecycle-broker ──> one bot container per WhatsApp account
                │                 (only service with          │
                │                  Docker access)             │
                └──────────── PostgreSQL + Redis <────────────┘
```

- **Operator console:** the web UI and the control plane. It signs operators
  in, edits settings, installs plugins, shows conversations and archives, and
  asks the broker to start and stop bots.
- **lifecycle-broker:** the only container with access to the Docker socket.
  It accepts start, stop and restart for a bot whose settings the console
  wrote, and nothing else.
- **Account runtime** runs one container per linked WhatsApp account. It runs
  the whatsmeow transport, commands, flows, jobs, the outbox and the installed
  plugins.
- **Plugins:** versioned packages listed in WAAPS, installed and enabled through
  Bot Profiles in the console. Plugins work through a versioned SDK
  (`packages/plugin-sdk`). Where a plugin needs an outside service (a
  calendar, a gallery, an identity provider), it gets it through a declared
  capability rather than a hard-coded website.
- **Deployment integrations:** code that exists for one particular deployment
  lives in `src/platform/integrations/`, and the bot reaches it only through
  `deploymentIntegrations.ts`. Today that is the Topomare integration (sign-in
  codes, website registration, gallery callback). It stays inert unless its
  `TOPOMARE_*` settings are set. `npm run boundary:check` keeps it from
  spreading into the rest of the host. `docker-compose.production.yml`,
  `docker-compose.topomare-mfa.yml` and `docker-compose.workspace-connector.yml`
  are that deployment's overlays; a standalone install uses
  `docker-compose.yml` alone (plus `docker-compose.external-infra.yml` if you
  bring your own PostgreSQL and Redis).

More detail:

- [docs/README.md](docs/README.md): a map of all the documentation.
- [docs/operations-reference.md](docs/operations-reference.md): configuration,
  commands, permissions, jobs, backups and troubleshooting.
- [docs/operator-console-central-auth.md](docs/operator-console-central-auth.md):
  console sign-in (local accounts, OpenID Connect, Topomare).
- [docs/plugin-runtime-v0.2.md](docs/plugin-runtime-v0.2.md): the plugin model
  and what each Core API version added.
- [docs/wabs.md](docs/wabs.md): WAAPS (Plugin Store for WAAP).
- [docs/official-plugins.md](docs/official-plugins.md): the official plugins.

## Development

```bash
npm install
npm run prisma:generate
npm run dev:console       # console with source mounts (docker-compose.dev.yml)
npm test                  # vitest
npm run lint              # typecheck + console UI lint + host boundary check
```

The repository is a TypeScript/Node.js application:

- `src/platform`: platform services and the operator console;
- `src/runtime`: the account runtime;
- `src/platform/transport/whatsmeow`: the whatsmeow daemon and the lifecycle
  broker, in Go.

`AGENTS.md` has the contribution rules for the console and the containers.

`docker-compose.production.yml` and `ops/` belong to one release-managed
deployment: signed releases, a host lifecycle broker, and an external identity
service. You don't need them to run WAAP.

## License

MIT, see [LICENSE](LICENSE).

See the [plugin upgrade sequence](docs/plugin-unit-upgrade.md) before installing Core API 0.3.106.
