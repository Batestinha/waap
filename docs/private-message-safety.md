# Private message safety

WhatsApp restricts accounts whose private messages look like bulk or automated messaging. The signs
are many people messaged first, identical texts and bursts. A restriction stops the account from
starting chats for 24 hours or more, and it can remove the account's linked devices, which takes the
bot offline until someone re-links it. On 2026-11-30 a late welcome (about 200 private messages, mostly
to people who had never written to the bot) plus a correction burst got the maintainers' bot account
restricted in under two hours.

So every private message passes an account-wide guard **before** any WhatsApp provider is called. The
guard doesn't depend on who sends: plugins, flows, the assistant, operator console sends and scripts
are all held to it (`src/platform/transport/privateMessageSafety.ts`). It sits in the pace gate
(`src/platform/transport/paceGate.ts`, [below](#the-pace-gate-no-exceptions-12-09)), the one path every call to
WhatsApp takes.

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
| Media downloads (incoming media, sticker images) | 2 s / 10 | 4 s / 5 | 8 s / 3 |
| Read receipts | 2 s / 20 | 4 s / 10 | 8 s / 5 |
| "Typing…" and "recording…" | 2 s / 10 | 4 s / 5 | 8 s / 3 |
| Connecting, pairing, unlinking (not a setting) | 2 min / 3 | 2 min / 3 | 2 min / 3 |

- **One message until they reply.** Someone who never wrote gets one private message (`messagesUntilReply`,
  up to 3), then nothing more until they write to the bot. That ends a multi-part welcome after its first
  part: put the rest in one message, or in the group.
- When WhatsApp rate-limits a private message, **new people stop for 6 hours** (Cautious 12, Extra
  cautious 24). Repeats double the pause, up to 24 hours. People who wrote are not paused.
- `newPersonBurst: 0` stops messages to people who never wrote, which suits a recently restricted account.
- The buckets are kept in Redis, shared by every process of the account, so a restart hands out no fresh
  burst. While Redis can't be reached, group changes and lookups are paced in the process and messages to
  people who never wrote are held. A state saved before 12-09 carries its last day into the buckets once.
- Reads of the daemon's own store (known contacts, chats, the bot's own address, poll votes) ask WhatsApp
  nothing and aren't paced. Read receipts and media downloads are, since 12-09 (below).
- A policy saved before 12-09 keeps its preset: the new values come from the preset it was saved from
  (told by its first-contact limit or its spacing), and its hourly and daily budgets are dropped when read.
  A saved `firstContactsPerDay: 0` keeps new people stopped.
- Every value is editable per account within its traffic limits, by default at most double Standard's (see
  [Traffic limits](#traffic-limits)).

## The pace gate: no exceptions (12-09)

User, 2026-12-09: "the pacing can have no exceptions". The pace gate (`src/platform/transport/paceGate.ts`)
wraps the router, and `createRuntimeTransport` is the only way a process gets a transport (a test fails if
anything else builds an adapter or a router, or reads the daemon's address). Every transport method has a
lane in `TRANSPORT_PACE_RULES`, a table with no default, so a new method doesn't compile until it has one:

- **governed**: group reads and changes, creations, contact and account changes, queued one at a time by the
  account's group-control governor;
- **message**: private and group messages and message operations (edits, deletions, pins, reactions, votes,
  forwards, locations, contacts), on the message pace above. A process without a message pace can send nothing;
- **flow**: everything else that reaches WhatsApp, on a bucket of its own: media downloads, read receipts,
  "typing…", requests to the phone (history, messages the device lacks), connecting and pairing;
- **local**: answered from WABP's or the daemon's own data; each row says what it reads, and the list is
  checked by a test.

Chat operations go by what they do (`operateChat`: a look-up, a message, a read receipt, "typing…" or a
change to the account's chat state). The router's own controls have lanes too, and the gate hides everything
else it has, so nothing reaches a provider around it.

**Group snapshots.** The four group reads (metadata, members, member snapshot, the bot's permissions) are answered
from what the account read in the last 5 minutes (`groupSnapshotCache.ts`, in Redis, so a restart doesn't read
every group again). Each account keeps its own answers, since they say what that bot is and may do. Only the member list
is shared, and only with a bot that list shows as a member, so a crew reads a group once. The bot's own change to
a group, and any member change it hears of, drops the group's answers and the shared list; a read under way at that
moment isn't kept. A read pinned to a provider other than whatsmeow is always live.

**WhatsApp's stop.** After WhatsApp rate-limits any call of the account, **all** of its traffic pauses:
5 minutes, doubling up to an hour (Cautious 10 minutes to 2 hours, Extra cautious 20 minutes to 4 hours), and
never less than 5 minutes, whatever an account's settings say. Before 12-09 it was 60 seconds for group
operations only, and on 12-08 an account was rate-limited again right after it. Connecting is the one call
the stop doesn't hold: it asks nothing of anyone and receives, and holding it would leave the account deaf.
It keeps its own pace. The 6-hour pause for new people after a private-message rate limit stays as well.

**WhatsApp's time-lock.** When WhatsApp refuses a send with 463 (the account messaged too many people who never
wrote), the daemon reports it as `reachout_timelock` and the message counts as not sent. People who never wrote then
wait: until the end WhatsApp gives in its time-lock notice (`NotifyAccountReachoutTimelock`, which the daemon passes
on), or like a rate limit (6 hours, doubling) when it gives none. A notice that the lock is over changes nothing, and
the pause runs out on its own. People who wrote are not held.

**"Typing…" before sends (12-09).** Before a text or media message, the bot shows "typing…" ("recording…" for a
voice note) for about as long as a quick typist would take: 30 ms a character, between 1 and 4 seconds, give or take
a fifth. It goes after the message's own pace, on the typing pace above. When that is used up, or typing fails, the
message goes without it, so typing never holds a message back. Critical sends (login codes) don't type. For WhatsApp to
show it, the daemon tells WhatsApp the account is online once per connection, as WhatsApp Web does when it opens.

**Priority, not exceptions.** User, 2026-12-09: "formalize exemption by giving the queue priority rules".
Every call runs at a tier (`pace.ts`):
- **critical**: system work that must not wait (the host's login codes and their explanation) and plugins an
  operator has granted queue priority. A plugin asks for it in its manifest (`queuePriority: { reason }`); the console
  then shows a switch for it under Queue priority, per account, off by default, asking first. The gate tells a
  plugin's work by its send origin (hooks, jobs, actions, outbox messages), and grants it only while the loaded plugin
  still asks. It never waits for the pace, skips "one message until
  they reply", and still counts: the bucket may go below zero, so everything else slows down to make up for
  it. WhatsApp's stop still holds it.
- **interactive**: direct requests, which are commands, the assistant, operator console actions, replies queued as
  interactive in the outbox, a reply to someone who just used a command, and interactive group reads. It
  goes ahead of background reads and may use the reserve.
- **background**: everything else. It leaves a fifth of each burst (rounded down) for the two above, so a
  sweep can't starve a reply.

Outside the gate is only the protocol's own housekeeping that every WhatsApp client does: keepalives,
encryption sessions and device lists, and acknowledging what arrives. Still to close:
- look-ups the whatsmeow daemon makes inside one call (reading a group before changing it) ride on that
  call's token until the daemon reports them;
- the Baileys provider starts its own connection when a Baileys-only method is first used; it goes away with
  Baileys;
- the console's WhatsApp Web compatibility monitor loads WhatsApp Web on its own schedule and pauses after a
  rate limit; it isn't bot traffic and doesn't use the transport.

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
