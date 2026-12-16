# waap documentation

See [running a bot without groups](independent-plugins.md) for private messages, self-chat, scheduled tasks and sender replacement.

See the [domain model](domain-model.md) and [migration register](domain-audit.md) for concepts and compatibility.
Start with the [README](../README.md): what waap is, the quick start, reaching
the console, signing in, backups, updating and how the parts fit together.

## Running waap

| Document | What it covers |
| --- | --- |
| [Docker runtime](docker.md) | The services, the Compose files, development, and the maintainers' release boundary. |
| [Operator console sign-in](operator-console-central-auth.md) | Local accounts, OpenID Connect, and Topomare's central session. |
| [Operations reference](operations-reference.md) | Configuration, commands, permissions, jobs, backups and troubleshooting, written around the maintainers' deployment. |
| [Accounts, sessions and runtimes](account-runtime-isolation.md) | How WhatsApp identity, linked-device state and running bots are kept apart; moving a community to another account; crews of employer and worker bots. |
| [Always-on recovery](always-on-recovery.md) | The **Always on** switch and how stopped bots are brought back. |
| [Outbox delivery](outbox-delivery.md) | How outgoing messages are stored, retried and delivered. |
| [Private message safety](private-message-safety.md) | The account-wide private-message limits, pacing and newcomer audience. |
| [Backups and restore rehearsal](wabp-backup-restore-rehearsal.md) | Ordinary backups, the coordinated backup, and the executable restore check. |
| [Language pack refresh](language-pack-refresh.md) | Keeping customized wording when language packs update. |
| [Upstream-dependent components](upstream-components.md) | Which core code depends on WhatsApp Web, Chromium, libraries or provider APIs, and how to declare new code. |

## Plugins

| Document | What it covers |
| --- | --- |
| [Official plugins](official-plugins.md) | The official plugins, the superseded ones, and the services they offer each other. |
| [waaps (Plugin Store for WAAP)](wabs.md) | Plugin sources, installing and updating, publishing to waaps, sideloading, security. |
| [Plugin runtime](plugin-runtime-v0.2.md) | Manifests, hooks, commands, services, private messages, identity, and what each Core API version added. |
| [Plugin SDK](../packages/plugin-sdk/README.md) | `@waaps/plugin-sdk`, module by module. |
| [Command audiences and conversations](plugin-command-interactions.md) | `interactionPolicy`: where a command's questions and results go. |
| [Integration command interactions](integration-command-interactions.md) | How Integration Manager applies declared interactions. |
| [Native WhatsApp inputs in guided flows](native-flow-engine.md) | Choice menus, inline forms, media, completion actions and Pixel verification. |
| [Confirmed assistant tasks](confirmed-workflows.md) | How the AI Assistant confirms actions, and poll consequences. |
| [Scope and resource clocks](plugins/scope-clock.md) | Time zones per scope and per resource. |
| [Reporting upcoming posts](plugins/upcoming-posts.md) | How plugins tell the assistant what the bot will post. |
| [PalhacoteCore semantic humour](palhacote-semantic-humour.md) | The AI Assistant's humour modes. |

## Operator console

| Document | What it covers |
| --- | --- |
| [Control catalog](operator-console-control-catalog.md) | Controls, runtime planes, APIs, and the vocabulary plugins use to draw their settings and panels. |
| [Native WhatsApp controls](native-whatsapp-controls.md) | Account qualification, protocol evidence, Cloud Flows and provider coverage. |
| [Compact WhatsApp Web](whatsapp-web-compact.md) | The console's floating WhatsApp Web window. |
| [Browser soak](operator-console-browser-soak.md) | Driving the built console in Chromium for longer checks. |
| [Console releases](operator-console-release.md) | Releasing the console alone, without restarting the bots, and the contracts it keeps with them. |
| [Phone UI tests](phone-ui-testing.md) | Repeatable tests on a real Android phone over ADB. |

## WhatsApp transport

| Document | What it covers |
| --- | --- |
| [Primary device pool](primary-device-pool.md) | Proposal: how the primary device grows, with measured costs per Android user and per Android. |
| [Whatsmeow stream watchdog](whatsmeow-stream-watchdog.md) | Heartbeats, reconnects and the inbound message ledger. |
| [WhatsApp private probes](whatsapp-private-probes.md) | The managed compatibility layer for WhatsApp Web internals. |
| [Whatsmeow reconstruction](../ops/vendor/whatsmeow/README.md) | The pinned upstream module and the local patch set. |
| [Patched dependencies](../ops/dependencies/README.md) | Upstream dependencies with maintained patches. |

## The maintainers' production deployment

These apply to the Topomare deployment, not to a standalone installation.

| Document | What it covers |
| --- | --- |
| [Topomare MFA delivery](topomare-mfa-whatsapp-delivery.md) | Sending Topomare's sign-in codes over WhatsApp. |
| [Event poll receipt repair](event-poll-receipt-historical-repair.md) | A one-off repair tool for historical event poll receipts. |
| [Assistant subscription sidecar](../ops/assistant-subscription/README.md) | Subscription clients for the AI Assistant. |
| [Private inference](../ops/ollama/README.md) | The private Ollama deployment. |
| [Vendored Topomare contracts](../vendor/topomare/README.md) | The compiled Topomare contracts package. |
| [Workspace connector contracts](../packages/workspace-connector-contracts/README.md) | The protocol shared by waap and the Workspace. |

## Historical

Kept for reading old releases and records; they no longer describe waap as it is.

- The maintainers keep the records of earlier releases (plugin model before waaps,
  workspace cutovers, soak tests, restore drills) in their deployment repository.
