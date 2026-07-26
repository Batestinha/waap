# Official Plugins

The first-party plugin source lives under `src/plugins/official`. Bundled official plugins are exported through `BUNDLED_PLUGINS` by `src/platform/pluginRuntime/registry.ts`; they are installed as bundled definitions but are not enabled for scopes by default. Catalog-distributed official plugins are packaged under `src/plugins/official-catalog` and offered by the official registry at `PLUGIN_OFFICIAL_REGISTRY_URL`; they are not installed until an operator installs them from Plugin Catalog. `DEFAULT_PLUGINS` remains empty.

Install catalog plugins first, then enable and configure plugins with the existing plugin lifecycle commands, for example `/plugin enable official.moderation-basic` and `/plugin config official.moderation-basic enabled=true dryRun=true`, using the current scoped plugin administration flow. Plugin-specific commands such as `/mod status`, `/pub status`, and `/stats today` require the plugin to be installed and enabled for the resolved scope.

## `official.moderation-basic`

Purpose: deterministic group moderation for links, banned phrases, media/stickers, flood bursts, warnings, manual lock/unlock, rule testing, and basic raid locking.

Events: `message`, `participant.change`, `plugin.job`

Dangerous actions: `message.delete`, `group.removeParticipant`, `group.lockMessages`, `group.unlockMessages`, `group.revokeInvite`

Jobs: `warning.expire`, `raid.unlock`, `temporary.lock.expire`

Safety defaults: `enabled=false`, `dryRun=true`, link and phrase policies `off`, flood disabled, raid disabled.

Commands:

- `/mod status`
- `/mod rules`
- `/mod set <key> <value>`
- `/mod allow-domain <domain>`
- `/mod block-domain <domain>`
- `/mod banned list|add|remove <phrase>`
- `/mod warn <userWid-or-mention> <reason>`
- `/mod pardon <userWid-or-mention> [warningId]`
- `/mod warnings <userWid-or-mention>`
- `/mod lock [durationSeconds] [reason]`
- `/mod unlock [reason]`
- `/mod test <message text>`

Notes: the plugin only returns controlled actions. Destructive actions still require `MANAGE` mode, manifest declaration, and bot capabilities.

## `official.onboarding-rules`

Purpose: welcome messages, rules display and acceptance, local captcha, probation state, join/leave audit events, and membership request policy.

Events: `message`, `participant.change`, `plugin.job`

Dangerous actions: `group.removeParticipant`, `group.approveMembershipRequest`, `group.rejectMembershipRequest`

Jobs: `captcha.timeout`, `probation.expire`

Safety defaults: `enabled=false`, welcome/rules display enabled, no required acceptance, captcha disabled, no timeout removal, probation disabled, membership auto-approve/reject disabled.

Commands:

- `/welcome status`
- `/welcome set <message>`
- `/welcome test`
- `/welcome on`
- `/welcome off`
- `/rules show`
- `/rules set <text>`
- `/rules require-acceptance on|off`
- `/rules acceptance-phrase <phrase>`
- `/captcha on`
- `/captcha off`
- `/captcha status`
- `/joinpolicy status`
- `/joinpolicy autoapprove on|off`
- `/joinpolicy autoreject on|off`
- `/probation on`
- `/probation off`
- `/probation status`

Notes: captcha is deterministic and local. Pending captcha state uses the ephemeral store; longer-lived rules/probation state uses plugin data records.

## `official.send-group-history`

Distribution: official catalog, not bundled.

Purpose: send the current group's existing archived history PDF export to new members in a private WhatsApp document with an optional caption.

Events: `participant.change`

Dangerous actions: none

Jobs: none

Safety defaults: `enabled=false`, `ensureArchivePolicy=true`, direct joins enabled, admin-added members enabled, approved membership requests enabled, duplicate delivery suppressed for 24 hours per scope/group/user.

Commands: none

Notes: the plugin ignores `membership_request` and sends only after WhatsApp reports `join`, `add`, or `membership_approved`. It does not replay, sync, or backfill archive data when users arrive; it exports only retained archive messages that already exist and skips empty archives. The configured caption is sent on the PDF document message, not as a separate text message. Use the operator-console Prepare History panel or `/history fetch` to run the explicit history fetch before relying on join delivery.

## `official.community-permanent-member-tag`

Distribution: official catalog, not bundled.

Purpose: keep the bot per-group WhatsApp member tag aligned with an operator-configured scope value.

Events: `participant.change`, `group.scope.covered`, `plugin.job`

Dangerous actions: `group.setMemberTag`

Jobs: `reconcile-covered-groups`

Safety defaults: empty tag value, apply-on-bot-join enabled, no exempt groups. With the empty default tag the plugin takes no mutating action until an operator configures a tag.

Commands: none

Notes: this plugin uses a private WhatsApp member-tag transport bridge and applies only the bot account member tag, not tags for other group members.

## `official.scheduler-announcements`

Purpose: one-off and recurring announcements, immediate announcements, quiet-hours settings, scheduled group locks, and unlock jobs.

Events: `plugin.job`

Dangerous actions: `group.lockMessages`, `group.unlockMessages`

Jobs: `announcement.send`, `announcement.reschedule`, `group-lock.lock`, `group-lock.unlock`, `quiet-hours.lock`, `quiet-hours.unlock`

Safety defaults: `enabled=false`, quiet hours disabled, group locking disabled unless configured or explicitly scheduled.

Commands:

- `/schedule add once <ISO-or-local-time> <message>`
- `/schedule add daily <HH:mm> <message>`
- `/schedule add weekly <day> <HH:mm> <message>`
- `/schedule list`
- `/schedule remove <id>`
- `/schedule pause <id>`
- `/schedule resume <id>`
- `/announce now <message>`
- `/announce at <ISO-or-local-time> <message>`
- `/quiet-hours status`
- `/quiet-hours set <HH:mm> <HH:mm>`
- `/quiet-hours on`
- `/quiet-hours off`
- `/group-lock at <ISO-or-local-time> <durationSeconds> [reason]`
- `/group-lock list`
- `/group-lock remove <id>`

Notes: ISO 8601 is preferred for one-off times. Local date-time values use the server timezone.

## `official.community-subgroups`

Distribution: official catalog, not bundled.

Purpose: member-facing community subgroup creation and subgroup profile controls.

Events: none

Dangerous actions: `group.setSubject`, `group.setDescription`, `message.pin`, `message.unpin`

Jobs: none

Safety defaults: `enabled=true`, maximum 128 requested members per subgroup creation flow. New subgroup policy defaults: invite fallback enabled, group info editable by admins only, messages open to all members, member adding open to all members, join approval off, disappearing messages off, parent community group creation limited to community admins, and parent community member adding open to everyone.

Commands:

- `/subgroup create`
- `/title`
- `/description`
- `/pin`
- `/unpin`

Notes: subgroup creation and profile changes still require the bot to have the relevant WhatsApp community or child-group admin capability. The plugin owns the shared community subgroup creation policy used by first-party subgroup creators such as `official.community-events`.

## `official.community-events`

Distribution: official catalog, not bundled.

Purpose: guided event creation with scoped polls, event subgroup lifecycle, and calendar export.

Events: `poll.vote`, `plugin.job`, `group.dismantled`

Dangerous actions: none directly; poll publishing goes through the configured `official.doas` dependency, and event subgroup creation uses the shared `official.community-subgroups` creation policy.

Jobs: `event.close`, `event.cleanup`

Safety defaults: `enabled=false`, one built-in climbing profile, calendar export enabled, subgroup cleanup after the configured event-profile offset.

Commands:

- `/event`
- `/event status`
- `/event cancel`

Dependencies: `official.doas`, `official.community-subgroups`

Notes: event profile JSON defines poll response classes separately from visible poll options. Options reference `responseClassId`; response classes define neutral behavior flags such as `includeInEventGroup` and `includeInAttendanceCount`, so operators can choose their own response vocabulary without code-level response meanings. Calendar exports can stay bot-hosted through a tokenized ICS URL, be exposed through the dedicated Tailscale Funnel sidecar, or be pushed to an operator-configured POST endpoint that accepts `scope_id`, `calendar_id`, `label`, and `ics_body` form fields. Event-created subgroups use `official.community-subgroups` scoped creation-policy defaults.

## `official.doas`

Purpose: scoped WhatsApp group and community administration through bot-mediated admin actions, including locks, invite revocation, membership request decisions, participant add/remove/promote/demote, and group profile updates.

Events: none

Dangerous actions: `message.delete`, `group.addParticipant`, `group.removeParticipant`, `group.promoteParticipant`, `group.demoteParticipant`, `group.lockMessages`, `group.unlockMessages`, `group.lockInfo`, `group.unlockInfo`, `group.revokeInvite`, `group.setSubject`, `group.setDescription`, `group.approveMembershipRequest`, `group.rejectMembershipRequest`

Jobs: none

Safety defaults: `enabled=false`, high-risk command confirmation required, community fan-out disabled unless explicitly configured.

Commands:

- `/doas status`
- `/doas lock`
- `/doas unlock`
- `/doas delete`
- `/doas approve`
- `/doas reject`
- `/doas add`
- `/doas remove`
- `/doas promote`
- `/doas demote`
- `/doas subject`
- `/doas description`
- `/doas info-lock`
- `/doas info-unlock`
- `/doas revoke-invite`

Notes: NL assistant tools can list participants, preview exact participant targets with admin/member filters, exclude the bot/requester/protected owners/super-admins, and execute exact approved targets through the same plugin-action executor used by commands. Elevated assistant DoAS tools require explicit confirmation. Destructive participant actions against the WhatsApp session, including reject, demote, and remove, are refused before any plugin action is emitted.

## `official.piwigo-gallery`

Distribution: official catalog, not bundled.

Purpose: original-quality WhatsApp document upload workflow for managed Piwigo galleries.

Events: `message`, `plugin.job`

Dangerous actions: none

Jobs: `piwigo-gallery.finalize`

Safety defaults: `enabled=false`, internal gallery URL and shared secret from deployment config, auto-finalize after 30 minutes, max file size 512 MiB.

Commands:

- `/gallery status`
- `/gallery configure enabled=yes auto=30 max=536870912`
- `/send gallery`
- `/upload`
- `/accept`
- `/refuse`
- `/login gallery CODE`
- `/register gallery Your Name`

Notes: active gallery upload setup and document collection are cancelled through the core `/cancel` or `/stop` controls, not a plugin-owned command. The plugin expects users to send photos/videos as WhatsApp documents so original quality is preserved. The gallery URL is an internal deployment setting (`PIWIGO_GALLERY_DEFAULT_BASE_URL`, `http://piwigo-gallery` in the local Docker deployment); the bot-to-Piwigo shared secret comes from `PIWIGO_GALLERY_DEFAULT_BOT_SECRET` or `PIWIGO_GALLERY_DEFAULT_BOT_SECRET_FILE`. The public account profile link used in WhatsApp account-link instructions is deployment-level config (`PIWIGO_GALLERY_ACCOUNT_PROFILE_URL`), with legacy scoped `accountProfileUrl` rows treated as compatibility fallback only. There is no account-global gallery fallback: every upload, link, and registration path resolves through a Piwigo-enabled scope. Existing-account link confirmations and WhatsApp-originated registration requests are accepted only from WhatsApp identities that belong to an enrolled managed group where this plugin is enabled and `enabled=true` on the group scope or an ancestor scope. The matching Piwigo-side plugin is `piwigo-wabp-integration`, exposed to the bot at `http://piwigo-gallery` in the local Docker deployment and serving the `wabp.piwigo.*` webservice namespace.

## `official.climbing-guide`

Distribution: official catalog, not bundled.

Purpose: searchable bot-owned catalog of climbing crags, sectors, routes, boulders, grades, locations, approaches, source metadata, aliases, and import runs.

Events: none

Dangerous actions: none

Jobs: none

Storage: plugin-owned SQLite database `catalog`, migrated from the package `migrations/catalog` directory.

Safety defaults: `enabled=false`, coordinates shown when configured data exists, online HTTPS imports disabled, JSON import size limited to 512 KiB.

Commands:

- `/crag status`
- `/crag search <name-or-area>`
- `/crag info <name>`
- `/crag near <lat>,<lon> [km]`
- `/crag import <climbing-guide-json>`
- `/crag import-doc`
- `/crag import-url <https-url>`
- `/crag alias add crag|sector|route <existing> | <alias>`
- `/crag source`
- `/sector list <crag>`
- `/sector info <sector-or-crag/sector>`
- `/route search <name-grade-or-area>`
- `/route info <name>`
- `/approach <crag-sector-or-route>`

Notes: local imports accept a climbing-guide JSON document with `source` metadata and nested `crags -> sectors -> lines`, either pasted into `/crag import` or attached as a replied `.json` document with `/crag import-doc`. Search uses SQLite FTS when the database has migration `002_fts.sql`, with LIKE fallback for older databases. Online imports accept the same JSON shape from HTTPS URLs only when `allowOnlineImports=true`. The plugin does not scrape guidebook sites; operators are responsible for importing only data they have rights to store.

## `official.insights`

Purpose: lightweight text analytics for message counts, command-like counts, link/media/forwarded counters, participant lifecycle counts, and weekly reports.

Events: `message`, `participant.change`, `plugin.job`

Dangerous actions: none

Jobs: `weekly.report`

Safety defaults: `enabled=false`, no message text storage, weekly reports disabled. Per-user activity stores user IDs unless `privacy.hashUserIds=true`, in which case a deterministic non-secret hash is used.

Commands:

- `/stats today`
- `/stats week`
- `/stats members`
- `/stats activity`
- `/stats links`
- `/stats media`
- `/stats moderation`
- `/report weekly on|off`
- `/report weekly`
- `/report send-now`

Notes: `/stats moderation` currently reports that moderation audit aggregation is not available. The plugin stores counts and metadata only, not raw message bodies.

## `official.weather`

Distribution: official catalog, not bundled.

Purpose: scoped current weather, forecast, wind, relative humidity, tide, wave, and marine-condition reports, plus a reusable weather API for other plugins.

Events: none

Services: `official.weather.v1.current`, `official.weather.v1.forecast`, `official.weather.v1.marine`

Dangerous actions: none

Jobs: none

Safety defaults: enabled, Open-Meteo provider, Lisbon default location, 10 minute response cache, weather metrics enabled for temperature, humidity, wind, precipitation, and weather code; marine metrics are opt-in.

Commands:

- `/weather`
- `/weather current`
- `/weather forecast`
- `/weather marine`

Notes: operator-console controls own the location, units, enabled metrics, cache TTL, and provider endpoints. Commands call the same service API used by other plugins. The default Open-Meteo provider does not require an API key; marine tide data uses sea-level height from the provider and should not be treated as navigation-grade tide guidance.

## `official.geocoder`

Distribution: WABS official catalog, not bundled.

Purpose: provider-neutral forward geocoding, reverse geocoding, and deterministic map links for other plugins.

Events: none

Services: `official.geocoder.v1.geocode`, `official.geocoder.v1.reverseGeocode`, `official.geocoder.v1.mapLinks`

Dangerous actions: none

Jobs: none

Commands: none

Notes: this plugin has no WhatsApp or assistant-facing surface. Both caller and provider plugins must be enabled for the same scope. Service callers receive structured place data and own any localized presentation. The Nominatim-compatible provider caches responses, applies a distributed endpoint-level request interval, sends an identifying User-Agent, and returns OpenStreetMap attribution with normalized results. The public OpenStreetMap Nominatim endpoint is suitable only for policy-compliant low-volume use; production deployments should configure a self-hosted or managed compatible endpoint.

## `official.nl-assistant`

Purpose: natural-language capability Q&A and tool-assisted operations for managed groups. The assistant answers from the current scope, enabled plugin state, command inventory, management mode, caller permission check, available bot capabilities, safe message/media metadata, and registered assistant tools. It validates model output as structured turns and never lets free-form text directly cause side effects.

Events: `message`

Dangerous actions: none

Jobs: none

Safety defaults: `enabled=false`, mention replies enabled only after the plugin and config are enabled for a scope, confirmation required for elevated tool calls, deterministic local model. Supported providers are `deterministic`, `openai`, `anthropic`, `google`, `openrouter`, and `ollama`. External providers use provider-specific encrypted DB-backed credentials: `modelCredentials.openai.apiKey`, `modelCredentials.anthropic.apiKey`, `modelCredentials.google.apiKey`, `modelCredentials.openrouter.apiKey`, and `modelCredentials.ollama.apiKey`. If the selected external provider has no configured key, the assistant falls back to deterministic mode. The deterministic provider is unmetered. External providers, including Ollama, are governed by request-count quotas by default: mode `enforce`, per-account daily `20`, per-account monthly `500`, and per-account per-scope daily `200`.

Commands:

- `/assistant status`
- `/assistant on`
- `/assistant off`
- `/assistant config`
- `/assistant quota`

Natural-language ingress: in groups, mentioning the bot starts an assistant thread. In private chats, a non-command message to the bot starts an assistant thread. Quote-replying to an assistant/bot message continues that thread in both group and private chats. If the quoted assistant message is not the latest assistant message in that thread, the quote reply branches from the quoted message and excludes later sibling turns from model context. Assistant thread state is stored as a bounded nl-assistant-owned message graph, not as a general chat archive. The caller must pass the existing `plugin.configure` permission path for managed-group questions, or `ops.read` for platform-admin private questions. The assistant answers, clarifies, refuses unsafe requests, or calls registered assistant tools. Read-only tools can run immediately; elevated tools are frozen and confirmed through WhatsApp before execution. Operational changes still belong on existing command/plugin/action paths with management-mode, permission, capability, confirmation, rate-limit, and audit checks. Assistant self-escalation, owner/subowner administration, permission administration, plugin lifecycle, trust, and plugin config mutation remain blocked.

Quota config lives under the assistant config `quota` branch. Use `/assistant config quota.enabled=true quota.mode=enforce quota.accountDailyLimit=20 quota.accountMonthlyLimit=500 quota.scopeDailyLimit=200` for scope defaults. `quota.mode=audit` records usage and over-limit observations without blocking. `quota.scopeDailyLimit=disabled` disables the scoped daily dimension; `0` means no requests are allowed for that dimension.

Per-account quota overrides use the existing identity config layer and are intentionally narrow:

- `/assistant quota` shows the caller's effective quota config.
- `/assistant quota @user daily=20 monthly=500 scopeDaily=200 mode=enforce enabled=true`
- `/assistant quota @user clear`

## Known Limitations

- The natural-language assistant can use the deterministic local model or external OpenAI, Anthropic, Google Gemini, OpenRouter, and Ollama providers. It validates output as structured turns and executes only registered tools through the runtime authority and approval system.
- These plugins do not include a dashboard or external runtime services.
- Scheduler local time parsing follows the server timezone unless an ISO 8601 timestamp is provided.
- Moderation policies are deterministic substring/domain checks; no regex or NLP matching is used.
- Insights hashing is stable but not secret-backed.
