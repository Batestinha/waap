# Bot Account And Instance Isolation

The platform separates the WhatsApp account binding from platform runtime tenancy:

```text
BotAccount(id=account-a, boundWid=...)
  -> BotProfile(id=profile-1, botAccountId=account-a)
  -> BotProfile(id=profile-2, botAccountId=account-a)
```

`BotAccount` is the durable WhatsApp account record. It owns the live WhatsApp WID binding in `boundWid` and enforces that one WhatsApp account cannot be claimed by two bot accounts.

`BotProfile` is the isolated platform runtime/profile under a bot account. It owns scoped configuration, governance state, plugin scope state, jobs, and audit targets. A bot account can have any number of bot profiles.

## Runtime Selection

Each `.env` or `.env.*` file selects both a bot account and a bot profile. The operator console selects an env file and forwards live WhatsApp actions to that runtime's `APP_BASE_URL` with that runtime's `BOT_INTERNAL_ADMIN_TOKEN`.

Named env files run through a distinct Compose project:

```bash
docker compose --env-file .env.bot-a -p wa-bot-bot-a up -d bot
```

The default `.env` keeps the default Compose project. Named runtimes must have unique values for:

- `BOT_PROFILE_ID`
- `APP_PORT`
- `APP_BASE_URL`
- `WA_LOCAL_AUTH_PATH`
- Compose project name (`wa-bot-<safe BOT_PROFILE_ID>`)

Set `BOT_ACCOUNT_ID` to the parent account id. Multiple env files may share one `BOT_ACCOUNT_ID` only when you intentionally want separate bot profiles under the same WhatsApp account. They still need separate `BOT_PROFILE_ID` values.

The runtime bridge status includes both `botAccountId` and `botProfileId`, and the operator console rejects runtime responses whose ids do not match the selected env file. This prevents pairing, unpairing, group discovery, and contact refresh actions from silently hitting the wrong bot process.

## Storage Isolation

Shared-DB tenancy is scoped primarily by `botProfileId`. These rows are isolated per bot profile or by a scope/group that belongs to one bot profile:

- `BotProfile`, `BotProfileConfig`, and `RuntimeSetting`
- `Scope`, `GroupRegistry`, `Subowner`, and `IdentityAccessRecord`
- `PluginInstance`, language-pack rows, quotas, runtime flow state, and archived WhatsApp chat/message rows
- Most audit rows through their scoped or grouped target

`BotAccount` is shared by all child bot profiles for the same WhatsApp account. Its `boundWid`, `firstSeenAt`, and `lastReadyAt` describe the parent WhatsApp account binding, not one child profile.

These rows remain global in shared-DB mode and are not a hard isolation boundary:

- `WaIdentity`, `WaIdentityAlias`, and `WaContactSnapshot`
- `BotSetting`
- `PluginInstallation`, `PluginRegistrySource`, plugin package metadata, and plugin data records without a scope
- Audit rows without a scoped or grouped target

Hard isolation means running each bot account with its own Compose project and its own Postgres, Redis, logs, and WhatsApp auth storage. Use separate databases/schemas if identities, aliases, bot-wide settings, plugin package trust state, or unscoped audit records must not be shared.
