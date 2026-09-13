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

Purpose: send the current group's existing archived history to new members as private WhatsApp documents in one or more selected formats, with an optional caption.

Events: `participant.change`

Dangerous actions: none

Jobs: none

Safety defaults: `enabled=false`, `ensureArchivePolicy=true`, PDF selected, direct joins enabled, admin-added members enabled, approved membership requests enabled, duplicate delivery suppressed for 24 hours per scope/group/user.

Commands: none

Notes: the plugin ignores `membership_request` and sends only after WhatsApp reports `join`, `add`, or `membership_approved`. It does not replay, sync, or backfill archive data when users arrive; it exports only retained archive messages that already exist. Delivery requires at least one non-system, decoded message in the configured history window. WhatsApp system/control messages remain archived; new undecoded transport placeholders are rejected before archive ingestion, while placeholder rows captured by older runtimes remain reportable in mixed-history exports. A history containing only system/control or historical placeholder rows is not sent. The format multi-selector supports PDF, HTML, TXT, and JSON. The configured caption is attached only to the first selected document, not sent as a separate text message. Use the operator-console Prepare History panel to run the explicit history fetch before relying on join delivery.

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

Events: `message`, `participant.change`, `poll.vote`, `plugin.job`, `group.dismantled`

Dangerous actions: `message.delete`; default cancellation, scheduled cleanup, external dismantle cleanup, and poll-replacement retirement revoke recorded event announcements and polls. New and replacement attendance polls use the required `official.poll-assistant.lifecycle.v1` service; pre-0.13 open/adopted generations retain the legacy Events/DOAS close path. Event subgroup creation uses the shared `official.community-subgroups` creation policy.

Jobs: `event.close`, `event.complete`, `event.provisioningRecovery`, `event.unplannedFinalization`, `event.cleanup`, `event.cancellationCleanup`, `event.announcementDelivery`, `event.editRepair`, `event.pollReplacement`, `event.attendanceLifecycle`, `event.weatherForecast`, `event.startTimeAgreement`, `event.questionKeyRenameRecovery`, `event.suggestionReconcile`

Safety defaults: `enabled=false`, `subgroupSuggestionConversion.policy=off`, one built-in climbing profile, calendar export enabled, subgroup cleanup after the configured event-profile offset.

Commands:

- `/event`
- `/event new`
- `/event edit [event ID or title]`
- `/event list`
- `/event status`
- `/event cancel`

Dependencies: `official.doas`, `official.community-subgroups`, `official.geocoder`, `official.poll-assistant >=0.3.0`; optional `official.weather`, `official.workspace-connector`

Attendance lifecycle ownership: Community Events 0.13 creates each new attendance generation through Poll Assistant with a stable key derived from the event ID and generation. Events persists the exact immutable request before creation is attempted, reconciles asynchronous publication after crashes, ignores direct Events vote writes for PA-owned generations, and finalizes only from Poll Assistant’s immutable named-ballot snapshot. Events continues to own all operator/user wording, attendance interpretation, announcements, and subgroup behavior. Once a PA-owned generation exists it is never converted back to legacy ownership. Existing legacy open/adopted generations close through their original Events readback path; their next edited replacement generation uses Poll Assistant.

Notes: each event profile defines one canonical location: either fixed coordinates or a text/choice question whose answer is geocoded and confirmed by the event creator. That location is stored with the event and reused by calendars and event weather; event forecasts never fall back to the weather plugin’s default location. The `official.weather` scope controls are authoritative for every atmospheric and marine metric. Atmospheric forecast text is sent first, with enabled marine information in a separate chat bubble. Tide forecasts use `Tide times for {place}, {date}:` followed by localized high/low tide lines.

Event templates support strict, nestable conditional blocks: `{{#if startTime}}, {hour}h{minute}{{/if}}` and `{{#if token}}…{{else}}…{{/if}}`. Conditions test whether the referenced template token has a non-empty value; interpolated values are never reparsed as template source. The profile builder validates the syntax, previews both supplied and omitted optional answers, and renames condition tokens together with ordinary `{token}` references when a question key changes. For example, `Bloco em '{place}': {weekday}, {dd}-{mm}-{yy}{{#if startTime}}, {hour}h{minute}{{/if}} Por: {creatorDisplayName}` omits the comma and time when `startTime` is absent.

Start-time agreement remains a separate per-profile, default-off Poll Assistant automation workflow for newly created events whose configured time question is optional. Its decision-poll contract and behavior are unchanged by attendance lifecycle ownership. It does not enroll existing or adopted events retroactively. Once the event subgroup exists, any due creation-time weather forecast is delivered first. Community Events then keeps Poll Assistant paused until authoritative WhatsApp membership shows someone other than the bot and event organizer in the subgroup. A qualifying participant admission wakes the agreement immediately; only then do the private part-of-day and exact-time ballot clocks begin. The default rounds last 60 minutes and offer half-hour candidates from 06:00–11:30, 12:00–17:30, and 18:00–23:30. Membership remains rolling until each cutoff: newcomers receive the remaining private ballot and leavers are removed from the electorate. A tie with at least one response is settled by Poll Assistant's audited deterministic random draw. With no participant response, the same two choices go privately to the organizer.

Until a time is agreed, the calendar entry is an all-day tentative event and event completion is fenced at the end of the local event date. Ballot deadlines never cross into the event's local day. If that day arrives before an agreement is complete, Community Events cancels any unfinished agreement, opens no further ballots, and privately tells the creator to choose the time with `/event edit`. Applying a result updates the stored start/end lifecycle, subgroup title, calendar entry, and completion job; a creation-time forecast that was already sent is not duplicated. Community Events always uses private ballot delivery for this workflow; the profile independently selects named or hidden voter disclosure.

`/event` is the command-family overview; it no longer creates an event. `/event new` starts creation, `/event edit` performs a structured edit, and `/event list` shows the scope's upcoming active events. An edit confirmed while the poll is open durably publishes a replacement poll, atomically installs the edited data under the same event ID and calendar UID, clears responses from the retired poll, and then removes the superseded publication on a best-effort basis. Stale close jobs and votes are fenced by the poll generation. Raw `/title` changes fail closed for an event-owned subgroup and direct the caller to `/event edit`, so event state cannot diverge from the WhatsApp subject or calendar.

Recovery note: if an open-poll replacement has an unknown publication outcome after its managed scope or group authorization was removed, restore the original managed scope/group mapping so receipt reconciliation can finish. Cancellation and poll close remain fenced while that outcome is unknown, preventing the authoritative poll from being revoked or finalized against ambiguous provider state.

Operators may opt a managed community into native subgroup-suggestion conversion with `subgroupSuggestionConversion.policy=auto_convert`; the policy is off by default. A conversion is eligible only for the scope's exact managed community when the Baileys feature provider is available, the bot is a community administrator, a verified joined child group can supply the provider query context, and the authoritative creator identity resolves. The Community Events plugin and profile configuration must permit that identity to create an event through current effective-scope membership, an announcement target must be configured, and the identity must not already have another active private flow.

An eligible suggestion starts a durable, fresh blank event-creation flow for its authoritative creator before the bot rejects that exact native suggestion. The suggested WhatsApp group title is untrusted: it is discarded, never persisted in the conversion ledger, and never used to prefill an event answer. If the flow cannot be started or safely deduplicated, the native suggestion is left pending; an uncertain rejection is reconciled from a later complete provider listing rather than guessed.

Event creation remains future-only. Open-poll editing is also future-only because the replacement must have a usable closing deadline; its confirmation explains that existing responses restart. Once a poll is closed, editing may move the event into the past after a dedicated confirmation that shows the exact managed-subgroup cleanup deadline. The deadline remains `startsAt + group.cleanupOffsetHoursAfterStart`: a past event still inside that window stays active until the configured deadline, while an already-expired deadline queues cleanup immediately. Confirming keeps the existing subgroup identity and calendar event, republishes only the event scope, and suppresses obsolete forecast delivery. The event becomes `completed/cleaned` only after normal cleanup succeeds; cleanup failures remain `active/cleanup_failed` and retry normally. Cleanup uses compare-and-swap claims so an old job cannot dismantle a subgroup after a concurrent edit has moved its deadline. Cancellation and successful cleanup attempt to remove every tracked event poll, calendar hint, group hint, and edit announcement by default; revoke failures are recorded and reported but do not replace the terminal event result with `cleanup_failed`.

Operators may configure a localized per-profile edit-announcement template, independently from event-group hints. Every confirmed semantic edit owns a durable operation key; retries use that same key, while no-op edits send no announcement and perform no calendar or lifecycle work.

Event profile JSON defines poll response classes separately from visible poll options. Options reference `responseClassId`; response classes define neutral behavior flags such as `includeInEventGroup` and `includeInAttendanceCount`, so operators can choose their own response vocabulary without code-level response meanings. Question keys are editable through the profile builder: a confirmed rename atomically migrates stored answers and every date, time, location, poll, group, calendar, hint, weather, and edit-announcement reference for that profile. In-flight flows created from the old profile revision fail closed instead of publishing stale keys. Calendar exports remain available to the sole-owner console. The runtime can publish each frozen generation to the legacy configured POST receiver, the explicitly bound Workspace `calendar.feed.replace.v1` projection, or both during shadow comparison; Topomare owns end-user subscriptions. Event-created subgroups use `official.community-subgroups` scoped creation-policy defaults.

Legacy hosted-calendar publication always uses the dedicated runtime-loaded secret selected by `PIWIGO_CALENDAR_PUBLICATION_SECRET_FILE`; calendar configuration cannot store an inline credential or borrow a service credential. Workspace publication uses only the dedicated connector service client and exact installation/scope binding. `EVENT_CALENDAR_PUBLICATION_MODE=dual` requires both paths to succeed, and `workspace` forbids the legacy secret. Every publication attempt retains the frozen generation and selects current deployment credentials rather than freezing a copy. Calendar subscription announcements persist their delivery intent before resolving the hosted URL; once an authorized hosted URL becomes available, recovery delivers the same idempotent intent exactly once. Operators can also reissue the initial announcement for an active event from the Events panel; terminal events remain fail-closed.

The event state machine has four canonical event statuses. `active` covers creation, open participation, and retryable lifecycle work; `completed` means event participation ended, although managed-subgroup cleanup may still be pending; `cancelled` is an explicit operator or creator cancellation; and `failed` is an unrecoverable event failure. Group lifecycle remains a separate diagnostic dimension (`poll_open`, `poll_closed`, `cleanup_failed`, `cleaned`, `missed`, or `none`), and only `cleaned` proves that cleanup succeeded (including when the subgroup was already absent). Successful cleanup atomically produces `completed/cleaned` and clears the event error. Calendar history is selected only by `calendarStatus`, so completed events with `included` status remain in the feed.

The Operator Console Events view exposes exclusive Scheduled, Cleaned-up, Cancelled, and Failed filters. Cancelled events take the Cancelled category; unrecoverable event failures and `cleanup_failed` lifecycles appear under Failed; only the `cleaned` lifecycle appears under Cleaned-up; and the remaining active or completed events appear under Scheduled. Scheduled and Failed start enabled, while the other two start disabled. Search composes with those filters, and the default sort uses the event start instant descending so events furthest in the future appear first.

## `official.poll-assistant`

Distribution: official catalog, not bundled.

Purpose: guided, durable WhatsApp polls with three user-facing purposes: Decide selects an outcome, Measure interprets response distributions or ordered scales, and Tally totals predefined non-negative quantities.

Events: `poll.vote`, `participant.change`, `plugin.job`

Dangerous actions: none directly; native poll publication uses the configured `official.doas` dependency, while lifecycle messages use the plugin runtime's idempotent text-delivery path.

Jobs: `poll.publish`, `poll.activate`, `poll.finalize`, `poll.private-issue`, `poll.deliver`, `poll.cleanup`

Services: `official.poll-assistant.automation.v1` retains the source-owned decision workflow. Version 0.3 also exposes `official.poll-assistant.lifecycle.v1` for source-owned, non-decision group surveys. Its idempotent `ensurePoll`, `inspectPoll`, `finalizePoll`, and `cancelPoll` methods bind access to the creating plugin. A source may retain presentation ownership, in which case Poll Assistant publishes the exact supplied native question and option labels but suppresses its generic announcement, result, cancellation, and failure copy. Finalization returns a digest-bound immutable named-ballot snapshot with stable voter identity and WID, selected option IDs, source message ID, interaction time, durable receipt time, and cutoff.

Safety defaults: new-poll ingress and member creation are enabled for current managed-group members, a 24-hour deadline normally starts at authoritative provider acceptance, there is no minimum turnout, the maximum deadline is 31 days, at most 20 polls may be active in one originating chat, private electorates are capped at 250 voters, private ballots are paced at 30 sends per minute across the account runtime (with the same ceiling per scope), and voter-level ballots are retained for 90 days after the latest required terminal delivery. Turning off new-poll ingress does not interrupt committed lifecycles.

Commands:

- `/poll` or `/poll create`
- `/poll <preset ID>`
- `/poll list`
- `/poll status <poll ID>`
- `/poll close <poll ID> --confirm`
- `/poll cancel <poll ID> --confirm`
- `/poll resolve <poll ID> <option ID or number> [more options] --confirm`

Dependency: `official.doas >=0.4.0`

Operator configuration: the Operator Console provides a structured Poll Creation Presets builder. Each named preset can be enabled, selected as the scope default, and configure purpose, rule details, closing, quorum, tie handling, ballot delivery, and voter disclosure as `ask`, `suggest`, or `fixed`. Suggested values remain editable in the guided flow; fixed values are prefilled and their questions are omitted. Delivery and disclosure are independent except for one safety constraint: hidden disclosure forces private delivery, while private delivery may be either named or hidden and group delivery is always named. The question and visible options always remain user-provided. `/poll <preset ID>` explicitly selects a preset; bare `/poll` uses the enabled default when one exists and otherwise retains the full guided flow. The console also configures the private-electorate cap (up to 250) and has a separate, default-off control for exposing provisional open-poll tallies to the natural-language assistant.

Natural-language assistant: three group-scoped tools list polls, retrieve aggregate results by stable poll ID, and close an explicitly selected open poll. Final stored results are authoritative. Open results use only event-derived aggregate ballots, are labelled provisional, omit voter identities and individual ballots, and are unavailable unless the operator enables them. Closing is a durable dangerous tool with mandatory confirmation and a fresh creator-or-`polls.manage` authorization check. A phrase such as `@bot close the poll and give us the result` therefore resolves “the poll” against the originating group, asks for confirmation, records the cutoff, and queues the normal authoritative readback and result delivery to that group.

Notes: setup begins in the managed group and continues privately when possible. A group-delivery poll publishes one native ballot in the originating group. A private-delivery poll sends an identity-bound native ballot to every eligible participant, coalesces their selections, and announces the authoritative result in the originating group. Rolling electorates admit joined participants and remove leavers until the cutoff without asking anyone to repeat an earlier vote. Named disclosure includes readable voter labels in the group result; hidden disclosure publishes aggregates only, while audit and archive retention remain governed by their independent policies. Decide supports plurality, single non-transferable vote, approval, multiwinner approval, and approve/reject rules with a predeclared tie policy. A random-draw tie is deterministic and emits an audit record containing the tied and selected option IDs plus the draw digest. Measure supports single- or multiple-choice distributions and ordered scales with median and mode. Tally maps each visible option to a configured whole-number value and reports the total. Two-round, exhaustive-ballot, and party-list seat-allocation workflows are not built into Poll Assistant itself; a source plugin may coordinate multiple automated poll lifecycles. Poll Assistant records and announces decisions but does not automatically execute arbitrary external effects.

The account-scoped SQLite lifecycle persists stable poll, round, and option identities; publication, finalization, delivery, and retry claims; rolling electorate transitions; authoritative readback; immutable source-lifecycle snapshots; aggregate results; and tie resolutions. Native poll publication, terminal text delivery, electorate capture, and historical vote readback are pinned to whatsmeow so fallback transports cannot weaken the durability contract. Private publication audits use a durable plugin outbox, and private voter/address/message identifiers are removed after the configured voter-level retention and provider receipt release. A relative deadline normally starts from the provider's durable acceptance receipt. If the provider accepted a poll but the process crashed before recording the receipt, recovery reuses the same deterministic poll identity and retains the earlier first-attempt anchor as a conservative cutoff; a retry can never extend the voting window. An absolute deadline is also enforced at the provider send boundary.

Deadline ballots use a bitemporal cutoff: the interaction timestamp and the platform's durable receipt timestamp must both be at or before the cutoff. This makes closure reproducible across retries and excludes updates that reach the platform late after downtime. Finalization waits for a serialized durable receipt frontier, then replaces event-derived ballots with the authoritative historical WhatsApp readback before calculating a result. Once every required terminal delivery succeeds and the configured retention period expires from the later of the terminal transition or latest delivery, cleanup removes Poll Assistant's electorate, vote-event, ballot, readback, and held transport-history identity data while retaining the poll definition, aggregate result, resolution, and delivery receipts. The independent chat archive and its state-event projection continue to follow the account's chat-archive retention and redaction policy.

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

Jobs: `piwigo-gallery.finalize`, `piwigo-gallery.announce-new-album`, `piwigo-gallery.media-dump-hint`

Safety defaults: `enabled=false`, HTTPS gallery endpoint plus a file-backed Topomare OIDC service identity from deployment config, auto-finalize after 30 minutes, max file size 512 MiB.

Commands:

- `/gallery status`
- `/gallery configure enabled=yes auto=30 max=536870912`
- `/gallery upload`

Gallery account registration, account linking, password codes, and login codes are not WABP surfaces. Topomare owns accounts and gallery access centrally at `https://topomare.de`.

Upload workflow: `/gallery upload` may be invoked in the intended managed group or in a private chat. With no active batch it starts setup; for a collecting batch it queues finalization; for a queued or finalizing batch it reports that state without enqueuing another job. Setup continues in a private conversation; if private delivery fails, the bot explicitly falls back to the originating group. A private invocation infers the target when only one eligible gallery scope exists, or accepts its name with `--scope`. When `official.community-events` is enabled for the scope and the exact subject-bound release preflight advertises event-community album source contract version 1, setup offers a choice between manual album details and an eligible recent/upcoming event. Event selections supply the place and local date, retain an immutable event snapshot in the upload batch, and are revalidated before collection starts. If that capability or service is unavailable, the existing manual flow starts directly. After confirmation, documents are collected only in the chat where setup originated. Each accepted document revalidates the immutable Topomare/Piwigo subject before media is staged and resets the configured idle deadline; `/gallery upload` revalidates again before it mutates the batch to queue immediate finalization. A state lookup failure, subject mismatch, release-preflight failure, or active-batch scope mismatch fails closed. Use the core `/cancel` or `/stop` controls to cancel active setup or document collection.

WebUI announcements: completed new-media uploads from Piwigo's Admin and Community WebUIs use the same source-neutral `piwigo.albumUploadObserved` action as bot-originated uploads. Piwigo must resolve the album to one explicit WABP scope; unmapped or ambiguous albums fail closed. The action requires an immutable album ID and, for every file, an immutable image ID plus the lowercase SHA-256 of its final bytes; delivery passes that digest through the announcement-only download endpoint and re-verifies the returned bytes locally. Unique image IDs merge into that scoped album's pending quiet period. An album has one lifetime announcement: retries and pre-delivery additions aggregate, but uploads observed after an `announced`, `skipped`, or `failed` terminal state do not create another announcement. Empty albums, replacements, and rejected uploads are ineligible; moderation-pending media is held until approval.

Technical notes: the plugin expects photos and videos to be sent as WhatsApp documents so original quality is preserved. Durable upload workflow, announcement, and album-source state is stored transactionally in an account-scoped plugin SQLite database. There is no runtime import of legacy plugin-data, link-request, OTP, JID-owned, or shared-secret state. Schema 011 is an operator migration: normal runtime startup refuses to apply it, and `ops/identity-cutover` applies it only after the reviewed schema-010 receipts still match and PostgreSQL Gallery flows/prompts, legacy Gallery `PluginDataRecord` prefixes, replayable BullMQ Gallery jobs, and every SQLite guard category are empty. Community Events integration uses the typed `official.community-events.album-source.v1` read service and is an optional plugin dependency, not a direct read of another plugin's database. Upload attempts use one durable v4 idempotency key across bounded retries and are replayed only when the exact release preflight advertises subject-upload idempotency contract version 4; event-backed uploads additionally require event-community album source contract version 1. Staged media is retained until Piwigo confirms the keyed result or the retry budget is exhausted.

Piwigo album observations enter each intended account runtime only at `POST /integrations/piwigo/album-upload-observed`. The route authenticates before body parsing with the dedicated RS256 client-credentials principal, requires the sole `wabp-gallery-callback` audience and exact `topomare-piwigo-gallery-callback` `azp`/`client_id`, verifies the versioned vendored `@topomare/contracts` callback envelope and exact `payloadJson` SHA-256, and then dispatches `piwigo.albumUploadObserved`. The account runtime owns the scope lookup; there is no account-global router, operator-console session, runtime admin-token, or shared-secret path. A durable per-account receipt makes an exact delivery idempotent and rejects a changed payload digest for the same event ID. The external HTTPS gateway must forward only this exact path to the intended runtime and preserve its `Authorization` header; it must not send the request through console browser authentication.

Callback receiver deployment is disabled when both callback identity variables are empty and otherwise all-or-none: `TOPOMARE_OIDC_ISSUER`, `TOPOMARE_WABP_GALLERY_CALLBACK_OIDC_AUDIENCE=wabp-gallery-callback`, and `TOPOMARE_PIWIGO_GALLERY_CALLBACK_OIDC_CLIENT_ID=topomare-piwigo-gallery-callback`. WABP never receives the callback client secret. Piwigo alone reads `PIWIGO_TOPOMARE_CALLBACK_OIDC_CLIENT_SECRET_FILE` and exchanges it at its configured token endpoint. The outbound WABP Gallery service remains separately configured by `PIWIGO_GALLERY_DEFAULT_BASE_URL`, `TOPOMARE_WABP_GALLERY_SERVICE_OIDC_CLIENT_ID` and its strict file-backed secret, plus the WABP/Piwigo provider namespaces. There is no shared-secret, direct-secret-environment, or account-global gallery fallback: every upload resolves through a Piwigo-enabled scope and a Topomare-bound subject. The matching Piwigo-side plugin is `topomare_wabp_gallery`, serving the current subject-bound upload and callback-v3 contracts.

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

Purpose: location-based current weather and forecasts through one WhatsApp command and one reusable query service.

Events: none

Services: `official.weather.v2.query`

Dangerous actions: none

Jobs: none

Safety defaults: enabled, Open-Meteo provider, 10 minute response cache, weather metrics enabled for temperature, humidity, wind, precipitation, and weather code; marine metrics are opt-in for service consumers.

Commands:

- `/weather {location}`
- `/weather {location} {day}`
- `/weather {location} {startDay}-{endDay}`

Notes: without a day selector, `/weather` returns current conditions. Day `0` is today; day `15` is the furthest accepted offset because Open-Meteo exposes at most 16 forecast days. Ranges are inclusive, so `0-5` returns six daily forecasts. Named locations are resolved through `official.geocoder`; quote a location ending in a number, such as `/weather "Area 51"`, so the final number is not parsed as a day selector. Operator-console controls own units, enabled metrics, cache TTL, and provider endpoints. The unified service accepts either a named location or a complete resolved location. Forecast service consumers may explicitly request enabled marine metrics with the atmospheric forecast. High/low tide times are extrema derived from the provider’s sea-level forecast series and should not be treated as navigation-grade tide guidance. The default Open-Meteo provider does not require an API key.

NL assistant integration: `official.weather.query` is a read-only typed assistant tool over the same unified query service and localized presenter as `/weather`. Its input accepts a named location and optional numeric `startDay`/`endDay` offsets from `0` through `15`; `1` means tomorrow. The assistant prefers this tool over constructing a free-form `/weather` command, and the tool is not exposed when the weather plugin is disabled for the target scope.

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

Ambient awareness is independently count-bounded. When enabled, it supplies up to `ambientContext.maxMessages` of the latest eligible group messages, with a configurable ceiling of 200. Message timestamps and calculated ages are soft relevance signals for possible topic drift; elapsed time does not remove a message from the bounded set or prove that it is unrelated. Persisted archive rows supplement the in-memory set after runtime restarts and include resolved sender names and aliases when known.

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
