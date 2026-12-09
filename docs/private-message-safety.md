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

| Audience | Who | Pace |
| --- | --- | --- |
| Contact | The person has written to the bot privately at least once (archived private message). | The private-message pace. |
| Requester | The person invoked a command or the assistant in the last 6 hours, but never wrote privately. | A new person: the new-person pace, one message until they reply. With a crew, their messages stay with this bot. |
| Newcomer | The person joined or was added to a group the bot manages or enrolled, within the newcomer window (default 24 hours). | A new person. |
| First contact | Everyone else. | A new person, and a pause after rate limits. |

Requesters, newcomers and first contacts have all never written to the bot privately. Since July 2026
WhatsApp time-locks linked devices that message such people (error 463) and counts every unanswered
message against a monthly cap, so one pace covers all three. Group messages have a pace of their own,
and group operations have their own traffic governor.

## Pace: rates, not quotas (12-09)

User, 2026-12-03: "wabp should never ever permit calling native whatsapp apis at super human speeds -
this is a great way to get banned. for strangers, even more so". User, 2026-12-09: "instead of enforcing
hourly or daily limits, it simply prevents quick bursts ... no more quota, just a rate". So every call
that reaches WhatsApp's servers goes at a **rate**, not against an hourly or daily budget. Each kind has a
token bucket per account (`src/platform/transport/pace.ts`):

- **one every** (the interval): the long-run pace; a token comes back every interval;
- **at once** (the burst): how many may go back to back after a quiet spell;
- **delay between** (the gap): a minimum time between two of them, plus random jitter.

Nothing fills up for the hour or the day: what is over the pace waits its turn (below).

| Kind | Standard: gap / one every / at once | Cautious | Extra cautious |
| --- | --- | --- | --- |
| Lookups (group reads, members, profile names and pictures) | 1 s / 5 s / 10 | 2 s / 10 s / 5 | 4 s / 20 s / 3 |
| Group and community changes (approvals, removals, promotions, settings, tags, links) | 2 s / 10 s / 4 | 4 s / 20 s / 2 | 8 s / 40 s / 1 |
| Group or community creations | 1 min / 1 h / 3 | 2 min / 2 h / 2 | 4 min / 4 h / 1 |
| Contact saves and other account changes | 2 s / 10 s / 5 | 4 s / 20 s / 3 | 8 s / 40 s / 1 |
| Group messages and message operations (edits, deletions, pins, poll votes), all chats | 2 s / 6 s / 10 | 4 s / 12 s / 5 | 8 s / 24 s / 3 |
| The same, in one chat | 6 s / 5 | 12 s / 3 | 24 s / 2 |
| Private messages to anyone | 2 s (+ up to 2 s) / 3 s / 10 | 4 s (+ 4 s) / 6 s / 5 | 8 s (+ 8 s) / 12 s / 3 |
| Private messages to one person | 6 s / 5 | 12 s / 3 | 24 s / 2 |
| New people (never wrote privately) | 10 min / 90 min / 3 | 20 min / 3 h / 2 | 40 min / 6 h / 1 |

- **One message until they reply.** Someone who never wrote gets one private message (`messagesUntilReply`,
  up to 3), then nothing more until they write to the bot. That ends a multi-part welcome after its first
  part: put the rest in one message, or in the group.
- When WhatsApp rate-limits a private message, **new people stop for 6 hours** (Cautious 12, Extra
  cautious 24). Repeats double the pause, up to 24 hours. People who wrote are not paused.
- `newPersonBurst: 0` stops messages to people who never wrote, which suits a recently restricted account.
- The buckets are kept in Redis, shared by every process of the account, so a restart hands out no fresh
  burst. While Redis can't be reached, group changes and lookups are paced in the process and messages to
  people who never wrote are held. A state saved before 12-09 carries its last day into the buckets once.
- Not paced, on purpose: read receipts (the read-receipt policy decides them), media downloads (they come
  from WhatsApp's file servers), and reads of the daemon's own store (known contacts, chats, the bot's
  own address).
- A policy saved before 12-09 keeps its preset: the new values come from the preset it was saved from
  (told by its first-contact limit or its spacing), and its hourly and daily budgets are dropped when read.
  A saved `firstContactsPerDay: 0` keeps new people stopped.
- Every value is editable per account within its traffic limits, by default at most double Standard's (see
  [Traffic limits](#traffic-limits)).

### Where the figures come from

Meta publishes no limits for linked devices, so the figures follow three sources:
- **This deployment.** On 11-30 an account was restricted after about 65 people who had never written in
  two hours, then 42 people in ten minutes. On 12-08 an account made 69 group reads in 79 s (0.64 s apart)
  and got two rate-limit pauses. In August, about 89 contact saves in a minute drew `rate-overlimit`. One
  read every 5.2 s for 24 hours, on another account, was never limited.
- **WhatsApp's documentation.** The Cloud API's pair rate (one message to one person about every 6 s), the
  463 time-locks for messages to people who never wrote (July 2026), and the monthly cap on unanswered
  messages (no published number).
- **Field reports of other WhatsApp clients**: bans after bursts of group creations and of messages to
  people who never wrote; reads and changes a few seconds apart run for months.

## Crews: work goes where it gets done soonest

A crew doesn't get around one bot's pace by piling work onto another: each account keeps its own pace, and
the crew routes by when each could do the work. `createPaceOutlook` (`src/platform/transport/paceOutlook.ts`)
answers, read-only and without locks, when an account could start and finish `count` calls of a kind
(`lookup`, `groupChange`, `groupCreate`, `contactSave`, `groupMessage`, `privateKnown`, `privateNew`), behind
what already waits and after a running pause. The new-person pace is per bot (user decision, 12-09), and
"one message until they reply" counts across the crew: messages from any member that the person hasn't
answered count, so a hand-off resets nothing, and the member that wrote first stays theirs.

The account runtime builds the outlook once and hands it to the crew (`CrewPrivateDelivery`'s `paceOutlook`).
Crew work goes onto the chosen member's own job queue with `createPaceEnqueue`
(`src/platform/jobs/paceEnqueue.ts`): the crew commits its work claim first, then enqueues; the job id is
`crew-` plus a SHA-256 prefix of the work key (BullMQ refuses `:` in ids), the raw key travels in the job,
and enqueuing a key again is a no-op, so a sweep may re-enqueue committed claims that lost their job.

## What over-pace work does: it waits

User, 2026-12-09: "currently actions are just lost if the quota is exceeded". Nothing over the pace is lost:
- A wait shorter than 15 s (messages) or 10 s (group operations) is waited out inline.
- Outbox messages wait in the outbox ([below](#what-a-held-message-does)).
- **Plugin actions** the pace refuses before anything was done (a group change, a direct send, a pin) wait
  in the bot's job queue as a `plugin.deferredAction` job and run when the pace allows; the plugin gets the
  outcome `deferred` with the time, audited as `plugin.action.deferred`. Its replay uses the plugin's
  manifest and the group's coverage as they are then, and waits again if the pace still refuses. Only
  actions that do the same whenever they run: not creations, dismantles, history deliveries, invite
  revocations, standings or queued plugin jobs, and not an action whose failure stops its batch. After
  6 hours of waiting it fails, as before. A scope moved to another account takes its waiting actions along.
- **A waiting action never overtakes a later one.** Each deferrable action marks itself as the latest for
  what it sets (`actionIntents.ts`): a group setting such as messages locked, one member's membership or
  admin role, a message's pin, a contact. A replay that is no longer the latest is dropped as superseded
  (audited as rejected), whichever plugin or crew bot acted later. Without this, a raid lock deferred past
  its unlock would replay after it and leave the group locked, and a removal deferred past the re-add
  would take the member out again. When the latest can't be read, those actions fail instead of waiting.
- **Jobs** that run into WhatsApp's rate limit or a group-operation pace go back until it ends, without
  using an attempt, for up to 6 hours.

## Traffic limits

How low or high each traffic setting may be set (group pacing and rates, private and group message
limits) is itself a setting of the account, not code (12-08). The runtime setting `transport.trafficLimits`
holds a lowest and highest allowed value per setting; a platform-wide row (no account) is the fallback, and
anything missing is the default limit, which is the bound the code had before:

```json
{ "groupControlGovernor": { "lookupBurst": { "max": 40 } }, "privateMessageSafety": { "newPersonBurst": { "max": 5 } } }
```

- The console shows them on the traffic page, collapsed under **Limits: group changes and lookups** and
  **Limits: messages**: "Lookups at once: highest allowed", and so on. Each change asks first and is
  audited, because beyond the defaults the account may use WhatsApp faster than a person would.
- Each traffic setting's control offers only values inside its account's limits, and a limit's lowest can't
  pass its highest.
- Every read of a policy, in the bots and in the console, moves each value into its limits. A limit lowered
  below a saved value wins: the setting reads as the limit, with a warning, until the limit is raised again.
- What stays in code is only what keeps a value meaningful: whole numbers up to 2,147,483,647 (the longest
  delay a timer holds), and 0 only where 0 already meant none or no wait. A limits row the bots can't use
  never stops traffic: the unusable bound keeps its default. Limits of the hourly and daily budgets
  (before 12-09) are ignored when read and dropped when the row is next saved.

## What a held message does

Nothing is sent. The router throws `PrivateMessageHeldError` (`code: 'private_message_held'`) with
`retryAt` and a `reason`:
- `throttle-pause`: WhatsApp throttled a private send; new people wait
- `awaiting-reply`: one message until they reply; due at once when they write (to this bot or another in its
  crew), otherwise tried again every 6 hours (or let `deliverBy` end it)
- `new-people-stopped`: `newPersonBurst` is 0
- `new-person-pace`, `person-pace`, `private-pace`, `spacing`: the pace
- `group-pace`, `group-chat-pace` (group messages; `audience: 'group'`, audited as `outbox.group_message_held`)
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
the account's pace allows. A burst of 60 welcomes simply takes as long as the pace needs.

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
private message to a crew worker whose own pace allows a send now (see
[crews](account-runtime-isolation.md#crews-employer-and-worker-bots)). Each account keeps its own pace,
and plugins don't change.

## Designing features with this in mind

- Prefer one message in a group over many private messages. A late welcome or an update notice
  belongs in the scope's group.
- Let people start the private chat (for example, "send /help to the bot"). Once they've written,
  replying is cheap.
- Never follow a private campaign with a second burst (corrections, reminders). Correct it in the
  group, or spread it over days.
