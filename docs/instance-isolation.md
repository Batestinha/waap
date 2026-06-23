# Bot Instance Isolation

This platform supports multiple bot runtimes by treating each `.env` or `.env.*`
file as a distinct runtime instance. The operator console selects an instance by
env file and forwards live WhatsApp actions to that instance's `APP_BASE_URL`
with that instance's `BOT_INTERNAL_ADMIN_TOKEN`.

## Runtime Isolation

Named env files run through a distinct Compose project:

```bash
docker compose --env-file .env.bot-a -p wa-bot-bot-a up -d bot
```

The default `.env` keeps the default Compose project for compatibility. Named
instances must have unique values for:

- `BOT_INSTANCE_ID`
- `APP_PORT`
- `APP_BASE_URL`
- `WA_LOCAL_AUTH_PATH`
- Compose project name (`wa-bot-<safe BOT_INSTANCE_ID>`)

The runtime bridge status includes `botInstanceId`, and the operator console
rejects runtime responses whose `botInstanceId` does not match the selected env
file. This prevents pairing, unpairing, group discovery, and contact refresh
actions from silently hitting the wrong bot process.

## Storage Isolation

Hard isolation means running each instance with its own Compose project and its
own Postgres, Redis, logs, and WhatsApp auth storage. This is the safest mode for
bot accounts that must be totally separate from one another.

Shared-DB mode is supported only as scoped tenancy. These rows are scoped by
`botInstanceId` or by a scope/group that belongs to one bot instance:

- `BotInstance`, `BotInstanceConfig`, and `RuntimeSetting`
- `Scope`, `GroupRegistry`, `Subowner`, and `IdentityAccessRecord`
- `PluginInstance`, language-pack rows, quotas, runtime flow state, and archived
  WhatsApp chat/message rows
- Most audit rows through their scoped or grouped target

These rows remain global in shared-DB mode and are not a hard isolation boundary:

- `WaIdentity`, `WaIdentityAlias`, and `WaContactSnapshot`
- `BotSetting`
- `PluginInstallation`, `PluginRegistrySource`, plugin package metadata, and
  plugin data records without a scope
- Audit rows without a scoped or grouped target

Use separate databases/schemas if identities, aliases, bot-wide settings, plugin
package trust state, or unscoped audit records must not be shared.
