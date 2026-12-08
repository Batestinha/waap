# Private message safety

WhatsApp restricts accounts whose private messages look like bulk or automated messaging. The signs
are many people messaged first, identical texts and bursts. A restriction stops the account from
starting chats for 24 hours or more, and it can remove the account's linked devices, which takes the
bot offline until someone re-links it. On 2026-11-30 a late welcome (about 200 private messages, mostly
to people who had never written to the bot) plus a correction burst got the maintainers' bot account
restricted in under two hours.

So every private message passes an account-wide guard **before** any WhatsApp provider is called. The
guard doesn't depend on who sends: plugins, flows, the assistant, operator console sends and scripts
are all held to it. It lives in the transport router (`src/platform/transport/privateMessageSafety.ts`),
the one path every transport method takes.

## Who counts as what

| Audience | Who | Limits |
| --- | --- | --- |
| Contact | The person has written to the bot privately at least once (archived private message). | Spacing and the human-pace budgets. |
| Requester | The person invoked a command or the assistant in the last 6 hours, but never wrote privately. | Spacing and the hourly limit. |
| Newcomer | The person joined or was added to a group the bot manages or enrolled, within the newcomer window (default 24 hours). | Spacing, the hourly limit and the daily newcomer budget (Standard: 15). |
| First contact | Everyone else. | Every limit, and a pause after rate limits. |

Everyone, contacts included, also counts against the human-pace budgets below. Group messages have
budgets of their own, and group operations have their own traffic governor.

## Human pace: every native call (Core API 0.3.61)

User rule, 2026-12-03: "wabp should never ever permit calling native whatsapp apis at super human
speeds - this is a great way to get banned. for strangers, even more so". A contact who wrote to the bot
doesn't make a burst safe, so WABP holds **every** call that reaches WhatsApp's servers to budgets per
hour (and per day), on top of spacing. People who never wrote to the bot keep the stricter limits of the
table above.

| Budget | Standard | Cautious | Extra cautious |
| --- | --- | --- | --- |
| Private messages to anyone, per hour | 60 | 40 | 20 |
| Different people messaged privately, per hour | 20 | 12 | 6 |
| Different people messaged privately, per 24 hours | 100 | 60 | 30 |
| Group messages and message operations (edits, deletions, pins, poll votes), per hour | 60 | 40 | 20 |
| The same, per 24 hours | 400 | 250 | 120 |
| Spacing between two group messages or message operations | 1.5 s | 3 s | 6 s |
| Group, community and account changes (approvals, adds, settings, contact saves), per hour | 60 | 30 | 15 |
| The same, per 24 hours | 400 | 200 | 100 |
| Server lookups (group reads, members, profile names and pictures), per hour | 900 | 450 | 225 |

- The counts are kept in Redis, shared by every process of the account, so a restart doesn't start a
  fresh budget. While Redis can't be reached, group changes and lookups are counted in the process and
  messages are held.
- A held message waits like any held private message (below). A group change or lookup over budget
  isn't attempted: it fails with a `TransportRateLimitError` (`local_cooldown`, `not_attempted`) and its
  `retryAt`, so jobs come back then, as after a WhatsApp rate limit.
- Not budgeted, on purpose: read receipts (the read-receipt policy decides them), media downloads (they
  come from WhatsApp's file servers), and reads of the daemon's own store (known contacts, chats, the
  bot's own address).
- A policy saved before 0.3.61 has none of these budgets; it gets the ones of the preset it was saved
  from (told by its first-contact limit and its change spacing), not Standard's.
- Every budget is editable per account within its traffic limits, by default at most double Standard's (see
  [Traffic limits](#traffic-limits)).

## Defaults: Standard

Very slow on purpose: a slow bot is better than a restricted one.

- At most **3 people messaged first per rolling 24 hours**, at least **20 minutes** apart.
- At most **3 messages per first contact per 24 hours**. A multi-part welcome fits; follow-ups wait.
- At most **20 messages per hour** to people who never wrote privately (requesters and first contacts).
- **2 s plus up to 2 s** between any two private messages.
- When WhatsApp rate-limits a private message, **first contacts stop for 6 hours**. Repeats double the
  pause, up to 24 hours.

The Cautious and Extra cautious presets on Settings → **Delivery** (formerly the Traffic policy page) are slower still: 2 and 1 first
contacts a day. Every value is editable per account within its traffic limits, by default for example at
most 20 first contacts a day, so no setting makes the account fast until someone raises a limit.
`firstContactsPerDay: 0` stops first contacts entirely, which suits a recently restricted account.

## Traffic limits

How low or high each traffic setting may be set (group pacing and budgets, private and group message
limits) is itself a setting of the account, not code (12-08). The runtime setting `transport.trafficLimits`
holds a lowest and highest allowed value per setting; a platform-wide row (no account) is the fallback, and
anything missing is the default limit, which is the bound the code had before:

```json
{ "groupControlGovernor": { "readsPerHour": { "max": 3600 } }, "privateMessageSafety": { "firstContactsPerDay": { "max": 5 } } }
```

- The console shows them on the traffic page, collapsed under **Limits: group changes and lookups** and
  **Limits: messages**: "Lookups per hour: highest allowed", and so on. Each change asks first and is
  audited, because beyond the defaults the account may use WhatsApp faster than a person would.
- Each traffic setting's control offers only values inside its account's limits, and a limit's lowest can't
  pass its highest.
- Every read of a policy, in the bots and in the console, moves each value into its limits. A limit lowered
  below a saved value wins: the setting reads as the limit, with a warning, until the limit is raised again.
- What stays in code is only what keeps a value meaningful: whole numbers up to 2,147,483,647 (the longest
  delay a timer holds), and 0 only where 0 already meant none or no wait. A limits row the bots can't use
  never stops traffic: the unusable bound keeps its default.

## What a held message does

Nothing is sent. The router throws `PrivateMessageHeldError` (`code: 'private_message_held'`) with
`retryAt` and a `reason`:
- `throttle-pause`
- `hourly-limit`
- `first-contact-daily-limit`
- `newcomer-daily-limit`
- `first-contact-spacing`
- `per-contact-daily-limit`
- `private-hourly-limit`, `people-hourly-limit`, `people-daily-limit` (human pace, everyone)
- `group-hourly-limit`, `group-daily-limit` (human pace, group messages; `audience: 'group'`, audited as
  `outbox.group_message_held`)
- `spacing`
- `safety-unavailable`

- **Outbox messages** (plugin `message.sendText`, polls, operator sends) wait. The row keeps its
  attempts, retries at `retryAt`, and later messages to the same chat wait behind it, so a multi-part
  message keeps its order. The first hold of a row is audited as `outbox.private_message_held`.
- **Direct sends** get the error. A durable feature should send through the outbox, or retry from its
  own schedule.
- Spacing shorter than 15 s is waited out inline, so replies to contacts just arrive a little later.

If the shared state in Redis can't be read, contacts still get replies and everyone else is held for
5 minutes.

## Paced delivery for plugins

Plugins never pace private messages themselves: they queue them, and WABP sends each one as soon as
the account's limits allow. A burst of 60 welcomes simply takes as long as the budget needs.

- Queue with `message.sendText` and an `idempotencyKey` (one per recipient and purpose), so a re-run
  never sends twice.
- **`deliverBy`** (Core API 0.3.42, ISO time): when a message is still held and the hold would end
  after this time, it isn't worth sending late. WABP then posts it in `privateDeliveryFallback`'s
  group with the person mentioned, or drops it if there is no fallback. Either way the row fails
  with a clear reason and is audited as `outbox.private_message_expired`.
- **`privateDeliveryEstimate(scopeId, recipients)`** (hook context, Core API 0.3.61) answers how long
  private messages to these people would take if queued now. WABP replays these very rules on a copy of
  the account's state (its crew included), after the private messages already waiting, and reserves
  nothing. Each recipient comes back with `contactedBot` (whether they ever wrote to the bot, the
  contact notion above) and `deliveredBy`, null when not within 7 days; `neverContactedBot`,
  `allDeliveredBy`, `queuedAhead` and a running `pausedUntil` sum it up. The plugin decides whether
  that is soon enough, for example a group post instead.
- **`privateDeliveryStatus(scopeId, keys)`** (hook context, Core API 0.3.42) reads where the
  plugin's own messages stand: `queued`, `held` (with `nextAttemptAt`), `retrying`, `sent`, `failed`,
  `fell-back`, `expired` or `unknown`. A panel can show progress without the plugin keeping its own
  copy. It reads only rows that plugin queued in that scope.

Worker bots spread a burst over several accounts on top of this queue: the employer hands a background
private message to a crew worker whose own limits allow a send now (see
[crews](account-runtime-isolation.md#crews-employer-and-worker-bots)). Each account keeps its own limits,
and plugins don't change.

## Designing features with this in mind

- Prefer one message in a group over many private messages. A late welcome or an update notice
  belongs in the scope's group.
- Let people start the private chat (for example, "send /help to the bot"). Once they've written,
  replying is cheap.
- Never follow a private campaign with a second burst (corrections, reminders). Correct it in the
  group, or spread it over days.
