# WhatsApp Group Management Bot

A reproducible TypeScript/Node.js MVP for a WhatsApp group-management bot. It uses `whatsapp-web.js` behind a thin transport adapter, Prisma/PostgreSQL for durable state, Redis/BullMQ for jobs, Fastify for health and calendar feeds, Zod for config validation, Pino logging, and Vitest tests.

## Disclaimer

`whatsapp-web.js` is unofficial WhatsApp Web automation. Using it may violate WhatsApp platform rules and can result in rate limits, account limitations, or loss of access. This project intentionally does not implement ban evasion, anti-detection behavior, spam, or mass unsolicited messaging. Access inventory can read the bot account's current contact list for bot-admin inspection and onboarding authorization. Use a dedicated bot account and understand the risk before enabling the real WhatsApp runtime.

## Architecture

```text
WhatsApp Adapter
  -> Message Normalizer
  -> Command Router
  -> Flow/Menu Engine
  -> Authorization/Policy Engine
  -> Feature Modules
  -> Job Queue
  -> External Integration Adapters
  -> Database/Audit Log
  -> Outbox
```

Business logic lives outside the WhatsApp adapter. Feature modules depend on `TransportAdapter`, not on `whatsapp-web.js`, so another chat transport can replace it later.

## Clean Setup

```bash
git clone <repo-url>
cd whatsapp-web.js
cp .env.example .env
docker compose up -d postgres redis
npm install
npm run prisma:generate
npm run prisma:migrate:dev
npm test
npm run typecheck
npm run dev
```

`npm install` skips Puppeteer browser download through `.npmrc`. For real WhatsApp runtime, provide a compatible browser environment for `whatsapp-web.js`.

## Environment

Required values are documented in `.env.example`: database, Redis, bot instance ID, WhatsApp auth strategy, local auth path, WhatsApp link method, app base URL, calendar token pepper, local secret encryption key, media storage directory, log level, Piwigo defaults, and `ENABLE_WHATSAPP_RUNTIME`.

Mock transport is the default:

```env
ENABLE_WHATSAPP_RUNTIME=false
```

Real WhatsApp runtime:

```env
ENABLE_WHATSAPP_RUNTIME=true
WA_AUTH_STRATEGY=local
WA_LOCAL_AUTH_PATH=.wwebjs_auth
WA_LINK_METHOD=pairing_code
WA_PAIRING_PHONE_NUMBER="+1 202 555 0108"
```

On startup the app requests a WhatsApp pairing code by default. `WA_PAIRING_PHONE_NUMBER` accepts international phone numbers with common formatting, such as `+351 912 345 678`; the runtime normalizes it before requesting the pairing code. Enter the logged code from the dedicated bot account's linked-devices screen. To use QR linking instead, set `WA_LINK_METHOD=qr`; the app will print a WhatsApp Web QR code. The first successful real WhatsApp ready event binds `BotInstance.boundWid`; mock transport startup does not claim the durable owner binding. Future real sessions must match unless `ALLOW_WA_REBIND_IN_DEV=true` in development.

For a small local settings UI that can toggle `ENABLE_WHATSAPP_RUNTIME`, configure pairing/QR login, and start or stop the dev bot process, run:

```bash
npm run bot:settings
```

The wrapper opens `http://127.0.0.1:3100/` by default, writes the runtime settings to `.env`, applies committed Prisma migrations with `npm run prisma:migrate`, and then starts the bot through `npm run dev`.

## Commands

- `/help`
- `/whoami`
- `/am me`, `/am inspect`, `/am sources`, `/am explain`, `/am list`, `/am refresh`, `/am refresh-contacts`
- `/om new-owner`, `/om accept`, `/om refuse`, `/om block`, `/om unblock`, `/om list`, `/om revoke`
- `/so list`, `/so revoke`, `/so audit`
- `/gm discover`, `/gm add-group`, `/gm new-scope`, `/gm attach`, `/gm detach`, `/gm mode`, `/gm health`, `/gm leave`
- `/fm list`, `/fm enable`, `/fm disable`, `/fm config`, `/fm status`, `/fm test`, `/fm explain`
- `/pm roles`, `/pm grant`, `/pm revoke`, `/pm matrix`, `/pm who-can`, `/pm why`, `/pm simulate`
- `/poll create`, `/poll close`, `/poll results`, `/poll cancel`
- `/event plan`, `/event create`, `/event list`, `/event cancel`, `/event calendar`, `/event export-ics`
- `/gallery link`, `/gallery unlink`, `/gallery status`, `/gallery upload`, `/gallery albums`, `/gallery approve`
- `/mod warn`, `/mod remove`, `/mod revoke-invite`, `/mod lock`, `/mod unlock`, `/mod info-lock`, `/mod approve-join`, `/mod reject-join`
- `/tag list`, `/tag assign`, `/tag revoke`, `/tag search`

`/help` may be invoked by any known account in private chat, or from a managed group. The bot always continues the help conversation in private chat with the caller. Help output is grouped by command family, sends one message per family, and keeps numbering continuous across those messages. The list is filtered by the caller's known type and access planes; bot contacts currently see only `/om new-owner`.

## Command Planes And Conversations

Commands are classified by two independent concepts:

- Command plane: `bot_admin`, `group_operation`, or `system`.
- Interaction profile: where the command may be invoked and where the bot continues the conversation.

Bot administration commands are private-chat oriented and require a bot-admin access plane unless explicitly marked as system onboarding. Group operation commands are group-chat oriented, require a managed group scope, and require either group-member or group-admin access depending on the action.

Interaction profiles are named clearly in code, such as `private_same_chat`, `group_same_chat`, `group_private_continuation`, and `group_ack_private_continuation`. For example, `/event plan` starts from a managed group, acknowledges in the group, and continues the planning flow privately with the caller while retaining the original group scope.

## Known Accounts And Access Planes

Known type is the outer account classification. If an account is not known, it has no access planes. Stronger known types supersede weaker ones when an account qualifies for more than one:

- `bot_admin`: accounts with direct administrative relationship to the bot, such as the bound owner and active subowners.
- `bot_group`: accounts in groups the bot manages, with or without group privileges.
- `bot_contact`: accounts in the bot account's WhatsApp contact list that are not bot-admin or bot-group accounts.

Access planes describe the command surfaces a known account may use:

- `BOT_ADMIN`: the bound bot account/owner and active subowners.
- `GROUP_ADMIN`: group or scope administrators, moderators, managers, and WhatsApp group admins recorded from managed groups.
- `GROUP_MEMBER`: accounts passively observed as members of enrolled managed groups, or granted member-like scoped roles.

Managed-group participant records are refreshed from participant snapshots when groups are enrolled, checked, or used for help, and stale managed-group records are deactivated when members leave or admin/member state changes. Subowner and role revokes deactivate their access provenance. Bot-contact status is checked live through the WhatsApp transport contact list.

Unknown private messages are silent by default. Known non-admin private senders may reach system and audience-gated commands, but bot-contact accounts are limited to `/help` and `/om new-owner`. `/om new-owner` may be sent by a known WhatsApp contact even if that account has no existing bot relationship and is not in a managed group.

Use `/am me` or `/whoami` to inspect your own known type and access planes. Bot admins can use `/am inspect <wid>`, `/am sources <wid>`, `/am explain <wid> [scopeId]`, `/am list known-type bot-admin|bot-group|bot-contact`, `/am list access-plane bot-admin|group-admin|group-member [scopeId]`, and `/am refresh-contacts`. Group admins can run `/am refresh group` from a managed group to refresh participant and group-admin state.

## Owner And Subowners

The bound WhatsApp account is the inherent owner and bot-admin. Owner-manager commands are administrative private-chat commands.

Subowner onboarding is an owner-approved access request:

1. A known WhatsApp contact sends `/om new-owner` to the bot.
2. The bot creates a 5-minute owner approval session unless the requester is blocked, already has an active session, or is inside the per-account request cooldown.
3. The bot creates a single-choice `DecisionPoll` for the bound owner account and all active subowners with `Approve`, `Refuse`, and `Block` options. The deterministic controls are `/om accept sessionId`, `/om refuse sessionId`, and `/om block sessionId`.
4. The first valid bound-owner or active-subowner decision locks the session. Later visual changes to any copy of the poll are ignored. The bot replies to all owner recipients with the locked choice.
5. On approve, the requester immediately becomes an active subowner. Refuse terminates the request without granting access.

`Block` durably blocks future owner-onboarding requests from that requester until `/om unblock <wid>` is used. Repeated `/om new-owner` attempts from the same requester are deduped while a session is active and throttled for 15 minutes after each owner-facing request.

Use `/om list` to list active subowners, active owner approval requests, and blocked onboarding requesters. Use `/om revoke <wid>` to revoke an active subowner.

The legacy `/claim 123456789` OTP command remains only for compatibility with already-accepted OTP sessions from older deployments; new owner approvals do not issue OTPs.

Subowners can also run `/so list`, `/so revoke`, and `/so audit`. Self-revocation is blocked unless the user is the last subowner and explicitly confirms. Quorum-based revocation is marked as a TODO.

## Groups And Scopes

Groups are modeled as logical scopes, not as hard dependencies on WhatsApp Communities. Supported scope kinds are `GLOBAL`, `COMMUNITY_LIKE`, `GROUP_BUNDLE`, `STANDALONE_GROUP`, and `SINGLE_GROUP`.

Use `/gm discover` to cache adapter-known groups, `/gm add-group` from a group to enroll it, `/gm health` to snapshot bot capabilities, and `/gm mode OBSERVE|ASSIST|MANAGE` to set management posture.

## Features And Permissions

Each feature has a manifest declaring ID, version, commands, required permissions, required bot capabilities, config schema, dangerous actions, and jobs. Feature config inherits through the scope tree from parent to child, with more specific scopes overriding parent keys.

RBAC roles include `subowner`, `scope_admin`, `group_sudoer`, `event_manager`, `gallery_curator`, `poll_manager`, `moderator`, `trusted_member`, `member`, and `guest`. `/pm why` explains why an action is allowed or denied, including feature state, permissions, bot capability, and role hierarchy.

## Polls, Events, And Calendar

Poll records are stored in the database, sent through the adapter when supported, and vote updates are ingested into `WaPollVote`. Poll finalization has a BullMQ job type; manual result entry remains a TODO fallback.

`DecisionPoll` is the default bot-owned human prompt primitive. Use it when the bot needs one or more humans to choose option(s) and then commit a system action. Regular `/poll` remains the mutable user-facing poll surface for result capture and finalization.

DecisionPoll rules:

- Entries are always numbered and stored with stable option IDs.
- Callers choose `SINGLE` or `MULTIPLE`, plus optional min/max selection counts.
- If there are more options than allowed in one WhatsApp poll, the logical DecisionPoll is split into multiple physical polls. Polls after the first use the title `Continuation`.
- WhatsApp poll selections, readback reconciliation, and quoted text replies containing option numbers are equivalent inputs. Quoted numeric replies accept generous separators such as spaces, commas, semicolons, slashes, pipes, plus signs, ampersands, and `and`.
- The first valid eligible voter selection that satisfies the selection rule locks the DecisionPoll. Later vote changes are ignored.
- After lock, the bot echoes the locked choice(s) in each recipient chat, quoting the relevant poll message where possible. Feature-specific side effects run downstream from the locked DecisionPoll result.

`/event plan` starts a poll/text-backed planning flow. `/event calendar` and `/event export-ics` create secret-token ICS feeds. Subscribe to:

```text
/calendar/scope/:token.ics
/calendar/group/:token.ics
```

Calendar feeds do not expose WhatsApp phone numbers.

## Piwigo

Configure `PIWIGO_DEFAULT_BASE_URL` and `PIWIGO_DEFAULT_AUTH_MODE`. `/gallery link` stores user Piwigo credentials through a local encrypted placeholder using `SECRET_ENCRYPTION_KEY`; production deployments should replace this with KMS or Vault.

Uploads should be sent as WhatsApp documents, not photos/videos, to preserve received bytes. The MVP stages media locally, computes SHA-256, detects duplicates, records upload status, and includes TODOs for the full album/metadata/upload worker flow.

## Moderation And Tags

Moderation commands are bot-mediated sudo-style actions. Dangerous actions require typing `CONFIRM`, are rate-limited in process, check bot group capabilities, enforce role hierarchy, and audit actions. Warning is fully stored in DB; remove/lock/unlock/revoke-invite call adapter methods.

Tags are bot-owned scoped metadata with assignment, revocation, search, expiry fields, and audit trail.

## Jobs And Outbox

BullMQ job types are `poll.finalize`, `decisionPoll.reconcile`, `calendar.regenerate`, `piwigo.upload`, `outbox.send`, and `group.capabilityCheck`. Run workers separately:

```bash
npm run worker
```

The outbox stores outbound payloads before sending, deduplicates by key, marks sent only after transport success, retries transient failures, and delays between sends to reduce duplicate or bursty output.

## Backups And Dependency Updates

Create an on-demand backup:

```bash
npm run backup
```

Backups are written to `BACKUP_DIR` as timestamped `.tar.gz` archives. Each archive contains a `pg_dump` SQL export, a manifest, and the configured local runtime paths. By default those paths are `.env`, `.wwebjs_auth`, and `media-storage`. Configure:

```env
BACKUP_DIR=./backups
BACKUP_INTERVAL_MINUTES=1440
BACKUP_RUN_ON_START=true
BACKUP_RETENTION_COUNT=14
BACKUP_INCLUDE_PATHS=.env,.wwebjs_auth,media-storage
```

Run periodic automatic backups as a separate supervised process:

```bash
npm run backup:scheduler
```

The scheduler creates a backup on startup by default, then every `BACKUP_INTERVAL_MINUTES`. It prunes old archives after each successful backup according to `BACKUP_RETENTION_COUNT`. Production deployments should run this script through systemd, Docker, or the host process supervisor used for the app and worker.

To automatically apply dependency updates when `npm outdated` reports available wanted versions:

```bash
npm run deps:update
```

The updater exits without changes when dependencies are current. When updates are available, it creates a backup first, then runs `npm install <package>@<wanted>` for each reported package so `package.json` and `package-lock.json` stay in sync. Review and test the resulting diff before deploying.

Run automatic dependency update checks as a separate supervised process:

```bash
npm run deps:update:scheduler
```

The dependency update scheduler checks on startup by default, then every `DEPENDENCY_UPDATE_INTERVAL_MINUTES`. It uses the same updater path, so any detected update is preceded by a successful backup.

## Testing

```bash
npm run typecheck
npm run lint
npm test
```

Tests use mock transports and mocked HTTP responses. They do not require a live WhatsApp session or real Piwigo server.

## Troubleshooting

- Config validation fails: compare `.env` with `.env.example`.
- Prisma engine cache fails in restricted environments: scripts set `XDG_CACHE_HOME=.cache`.
- WhatsApp pairing code never appears: confirm `ENABLE_WHATSAPP_RUNTIME=true`, `WA_LINK_METHOD=pairing_code`, `WA_PAIRING_PHONE_NUMBER` is an international phone number, browser dependencies, and a valid LocalAuth path. For QR linking, set `WA_LINK_METHOD=qr`.
- Owner mismatch on startup: use the originally bound bot account, or set `ALLOW_WA_REBIND_IN_DEV=true` only in development. Development databases previously bound to `bot@mock` are automatically rebound on the first real WhatsApp startup.
- Calendar feed 404: generate a new feed and confirm the token was not revoked.

## Reproducibility

Keep Prisma migrations in Git. A future clone should be able to install, migrate, test, restore the latest backup archive, and start from the committed files plus `.env`.

## Security Notes

Do not paste secrets into group chats. Rotate `SECRET_ENCRYPTION_KEY` carefully because local encrypted secret refs depend on it. Keep calendar tokens private. Run the bot account with the minimum WhatsApp group privileges needed. Review audit logs for owner, permission, moderation, tag, poll, event, and gallery changes.

## Roadmap

- Production KMS/Vault secret provider.
- Complete Piwigo upload worker with staged-file lookup.
- Poll finalization policies: plurality, top N, quorum, creator tiebreak, manual finalize.
- Quorum-based subowner revocation.
- Adapter support for scheduled WhatsApp events and join approvals when stable APIs exist.
- Persistent distributed rate limits for dangerous actions.
