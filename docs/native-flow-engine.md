# Native WhatsApp inputs in guided flows

WABP core API 0.3.65 and plugin SDK 0.3.76 add native presentations to the existing flow engine. A plugin declares what it asks; WABP decides how each question appears (Core API 0.3.68). An existing plugin gets native controls without a new plugin release.

## When native controls are used

The engine sends a native control whenever the chat, the question and a connected provider allow it, and otherwise uses the paths in the table below. Native sends follow the selected account's message pacing settings.

An operator can turn each control type off for an account on its **Delivery** settings page, under **Native WhatsApp controls**: buttons, lists, forms, picture cards, the confirm button and event cards. All are on by default. Turning one off changes only how things look: the engine asks the same question as a poll, as numbered text, one question at a time, or with a typed `CONFIRM`, and announces events as text.

| What the plugin asks | How WABP presents it |
|---|---|
| One private choice | Buttons for one to three visible options, a list for four to ten. Back, Keep and Skip count toward those totals. Buttons need every label within 20 characters and list rows within 24, which is what WhatsApp shows before cutting a label off. A question with a longer answer is asked as a poll, which shows each answer in full, or as numbered text. Other sizes and unsupported content follow the existing presentation policy. |
| Several private choice questions in a row | One native form, when every possible answer leads to the same next question and that question reads the same whatever was answered. See [Engine-chosen forms](#engine-chosen-forms). |
| A choice that also accepts the person's own words | Buttons for one to three options whose labels fit (20 characters), with a line saying they may type their own answer. With more options, or a longer label, it is asked as text, since WhatsApp Web can't show lists. |
| Multiple selections, group menus, explicit text or actual polls | The engine uses its existing input and delivery paths. |
| Formal confirmation | One Confirm button wherever it can be sent; a typed `CONFIRM` always works too. Otherwise the person types `CONFIRM`. `confirmationMode` is deprecated and ignored. |
| Form | The recipient gets a native ChoicePicker form. If no connected provider can send it, the flow asks for the same fields in order. |
| Options with pictures | Give every option an `imageId` (and optionally a `description`): two to ten such options appear as a carousel, one card per option. Each `imageId` is the message ID of an image in the destination chat: one the bot sent there in the last 30 days (WABP keeps its media reference in `wabp_sent_images`), or any other image there that the bot's session or its primary device still holds (the bot asks the primary device for images it hasn't seen since it last started). Otherwise the ordinary choice menu runs. `step.carousel` still works but is deprecated. |

A choice menu freezes its offered IDs, original values and destination before dispatch. The engine correlates the response to the runtime binding, sender, chat, parent stanza and current step delivery. Android may return a template-button response for a native quick reply. Late taps from a prior visit and archive replay cannot advance the flow. An uncertain send holds the existing prompt for reconciliation using its original parent or a validated recipient reply.

**When a native control can't be used:**
- **Not sent yet** (held by message pacing, or no provider ready): it is sent later under the same parent.
- **Refused by WhatsApp:** a choice is sent as a poll or numbered text instead, and a form or tap confirmation continues as typed replies.
- **Optional form fields:** WhatsApp on Android won't submit a form with a field left blank, so a field that isn't required also offers **Skip this question**; picked alone, it leaves the field out. WhatsApp Web shows the form docked over the message box and blocks blank fields too; it sends the answers without quoting the form, so WABP matches them to the person's one open form that has those fields. Either way, the engine keeps the valid answers and asks for anything missing or unreadable (such as Skip picked together with an answer) as typed questions.
- **Typed replies:** a typed message never changes how the flow asks. People type for many reasons, such as answering someone else in the chat, so the native control stays open and later questions stay native. A typed answer still counts: an option's number or label for a choice, or `CONFIRM` for a confirmation. A form never takes a typed reply (unless it offers *type your own answer*), so anything else typed while a form or tap confirmation is open gets a short reply pointing to it. Anything else typed during a choice gets the usual correction.

## Engine-chosen forms

When a private flow reaches a choice question, the engine looks ahead before sending it. It tries the possible answers to that question (each option, and for a multiple choice also all options together), then to each following one, and adds the next question to a single native form only if all those answers lead to it and it reads the same under each of them. It stops at a question with pictures, mentions or more than ten choices (counting Skip and Keep), after twenty questions, and wherever the next question depends on what was answered. Two or more questions are sent as one form; otherwise the question is asked as usual.

On submit, the engine applies the answers in order exactly as separate taps would be applied, with the same values, navigation checkpoints and Back history. Before each answer it checks that the flow is at that question and that the question still reads as it was shown. A question offering Skip or Keep shows each as a choice, labelled as when it's asked on its own (Keep names the current answer), and picking one applies it exactly as tapping it would. An empty field means Skip where the question offers it. At the first missing or changed answer the engine keeps what it applied and asks the rest one question at a time, for the rest of the session. Every answer used was therefore given to exactly the question the flow would have asked at that moment.

## Forms and media

```ts
const survey: FlowStep = {
  id: 'preferences',
  kind: 'form',
  prompt: t('my-plugin.preferences'),
  fields: [{
    id: 'days',
    label: t('my-plugin.days'),
    required: true,
    multiple: true,
    choices: [
      { id: 'mon', title: t('my-plugin.monday') },
      { id: 'fri', title: t('my-plugin.friday') }
    ]
  }],
  nextStepId: 'review'
};
```

A successful submission writes the complete field-ID map to `state.data.preferences` and creates one navigation checkpoint. The conversational renderer persists its cursor and partial answers. Back edits the preceding field and Skip omits an optional field. Preview and assistant handling share the same validation and branching. A published Business-app form requires a qualified published form ID. Official Meta Cloud Flows require a configured Cloud sender, a verified live send and a signed submission. Both are separate from the inline renderer.

A plugin can set a step’s `introduction` or the flow’s `completionOutput` to `{ kind: 'album', mediaIds }` using two to ten staged items it owns. The engine verifies the bytes before sending, freezes a manifest and records the parent and each child separately. Keep the unsent staged items available until delivery completes. An album may hold images, videos or both. The `{ kind: 'table', rows }` output is retired (Core API 0.3.67): WhatsApp showed it as plain text, never as a table, so the engine now sends nothing for it. It still validates for plugins built against an older 0.3. Genuine incoming rich tables keep their existing display and forwarding paths.

## Completing an action

A plugin can return `{ actionId, version, input }` from `completionAction(state)` for a declared `flow_completion` action. The original owner, actor, binding and scope accompany one durable handoff. The host privately presents the resolved target and effect for typed approval. It rechecks current rights, target and inputs at execution. Each operation carries a durable receipt. Ambiguous dispatch waits for reconciliation.

| Owning plugin | Entry point and effect |
|---|---|
| Event Manager | From the saved event’s group or event subgroup, `/event native <eventId>` opens a private review. Event Manager supplies the current authorized schedule at preparation and execution. Its edit and cancel workflow actions operate on the associated WhatsApp event. Incoming RSVP changes update attendance per event and participant independently of the conversation. |
| Admin Assistant | From an enrolled group, `/admin channel-post` prepares text for the Channel authorized in that scope’s `flowChannelId`. Publication requires the actor’s send permission and the bot’s current Channel publishing rights. |
| Admin Assistant | From the parent community, `/admin subgroup-create` and `/admin subgroup-link` collect the subgroup and its visibility. Linking requires the enrolled child in the same scope. The operation reads back membership and visibility. |

These actions are available on every account. Each one still checks the actor's rights and the bot's current rights when it runs. Readers for delivered controls and persisted version-one text and poll plans stay available. Account privacy, QR codes, usernames, disappearing defaults, Status audiences and About are managed by the account controls.

## Announcing events

A plugin says what announcing an event consists of; WABP decides how it appears and keeps it matching the event.

```ts
await context.flowEngine.announceEvent?.({
  scopeId, eventKey: event.id, groupWid,          // an enrolled group of the scope (…@g.us)
  card: { name, description, startsAt, endsAt, timezone, location,
          call: 'video', allowGuests: true },
  extras: [creatorMention, joinLink],             // only what the card can't show
  fallback: wholeAnnouncement                     // optional: sent instead when no card can be sent
});
```

- **The card:** WABP posts a WhatsApp event card, then each extra as a reply to it. People answer on the card; read their answers with `getNativeEventAttendance`. `call` asks WhatsApp to add its own call link to the event. WhatsApp Web, which sends the cards, can't set an event reminder, so a card has none; say when to arrive in the description or an extra.
- **No card:** when the account's "Event cards" control is off, or WhatsApp refuses the card, WABP sends `fallback` if given, or else the card's details as text followed by the extras.
- **Keeping it current:** call `announceEvent` again with the new details after every change; a repeated call with the same details changes nothing. Leave `extras` and `fallback` out of a later call to keep the ones given first. WABP edits the card, or replies to the announcement with the new details when it went out as text or WhatsApp won't edit it. `cancelEventAnnouncement` shows the card as cancelled; for an event never announced it does nothing. A cancelled key can't be announced again, and an announced event stays in its group.
- **Delivery:** publishing runs as a job, so `announceEvent` returns `pending` at once. Every send is keyed, so a retried job never sends twice, and an hourly sweep (also run after a restart) picks up anything that failed. Extras go out once, with the first publication. A card whose send outcome stays unknown for 15 minutes is announced as text instead.

## Pixel 7a fixture, 5 December 2026

Test Bot 1 used WhatsApp Business 2.26.47.79 (264707903). Giz.ela used WhatsApp Messenger 2.26.47.82 (264708200). The isolated WABP flow engine and Go companion used the vendored whatsmeow revision `19d61352436f`, Web version `2.3000.1057494323` and PostgreSQL. The fingerprints below are truncated SHA-256 hashes of synthetic flow session IDs.

| Flow | Recipient action and stored result |
|---|---|
| Unchanged Event Manager menu, `07c76ad488f8` | Giz.ela tapped Juniper in the private menu. The Android template-button reply selected the original `fixture-0` value and opened that profile’s place question. |
| Inline form, `91e453d4db9c` | The recipient chose Cobalt, Monday and Friday and submitted the form. The engine stored `{"colour":"blue","days":["mon","fri"]}`. The opt-in confirmation button advanced once. A numeric reply left the typed confirmation open until `CONFIRM` arrived. |
| Conversational form, `0d53089ec494` | With native presentation disabled, the recipient answered the first field. The isolated flow runtime restarted and resumed at the second field. Its answers matched the native run. Each completed flow had three checkpoints, including exactly one for the form. |

The PostgreSQL tests also exercise duplicate and early replies, wrong sender or parent, crashes, changed permissions, subgroup visibility, media receipts and RSVP ordering. The hosted image smoke uses simulated WhatsApp delivery. New end-to-end Pixel evidence for flow-driven carousel and album delivery, event mutations, Channel posts and subgroup writes is still outstanding. Earlier device results for the underlying operations are recorded with their individual limitations. [Native WhatsApp control evidence](native-whatsapp-controls.md)
