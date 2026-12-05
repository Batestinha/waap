# Native WhatsApp inputs in guided flows

WABP core API 0.3.65 and plugin SDK 0.3.76 add native presentations to the existing flow engine. Each runtime binding qualifies operations independently. An existing plugin can use native choice menus without a new plugin release.

## Enabling presentations

Set `WABP_NATIVE_VERIFIED_OPERATIONS` to comma-separated entries such as `my-binding/flow/buttons,my-binding/flow/list`. Add `my-business-binding/flow/inline-form` after verifying that sender. The operator console passes these settings to managed account runtimes. `WABP_NATIVE_FIXTURE_BINDINGS` enables the experimental operations for explicitly named fixture bindings. Keep the Go companion and all managed providers on the same Redis request clock. Every initiated native request, including a retry or media request, takes a fresh grant at least three seconds after the preceding grant.

| Author's intent | Delivery |
|---|---|
| One private choice | Buttons for one to three visible options, a list for four to ten. Back, Keep and Skip count toward those totals. Other sizes and unsupported content follow the existing presentation policy. |
| Free text, multiple selections, group menus, explicit text or actual polls | The engine uses its existing input and delivery paths. |
| Formal confirmation | The user types `CONFIRM`. Set `confirmationMode: 'tap'` on an individual confirmation step to enable its single confirmation button on a qualified binding. |
| Form | A Business sender with the inline-form operation can send a native ChoicePicker. Other flows ask for the same fields in order. |
| Visual choice | Add `step.carousel.cards` with the source `imageId`, description and offered `optionIds`. Give the corresponding options stable `id` values. The linked Web provider must resolve the images in the destination chat. When preflight fails the ordinary choice menu runs. |

A choice menu freezes its offered IDs, original values and destination before dispatch. The engine correlates the response to the runtime binding, sender, chat, parent stanza and current step delivery. Android may return a template-button response for a native quick reply. Late taps from a prior visit and archive replay cannot advance the flow. An uncertain send holds the existing prompt for reconciliation using its original parent or a validated recipient reply.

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

A plugin can set a step’s `introduction` or the flow’s `completionOutput` to `{ kind: 'album', mediaIds }` using two to ten staged items it owns. The engine verifies the bytes before sending, freezes a manifest and records the parent and each child separately. Keep the unsent staged items available until delivery completes. Image albums use `flow/album`. Video-only or mixed albums additionally require `flow/album.video` or `flow/album.mixed`. For an authored table use `{ kind: 'table', rows }`. Recipients receive text with one row per line. Genuine incoming rich tables retain their existing display and forwarding paths.

## Completing an action

A plugin can return `{ actionId, version, input }` from `completionAction(state)` for a declared `flow_completion` action. The original owner, actor, binding and scope accompany one durable handoff. The host privately presents the resolved target and effect for typed approval. It rechecks current rights, target and inputs at execution. Each operation carries a durable receipt. Ambiguous dispatch waits for reconciliation.

| Owning plugin | Entry point and effect |
|---|---|
| Event Manager | From the saved event’s group or event subgroup, `/event native <eventId>` opens a private review. Event Manager supplies the current authorized schedule at preparation and execution. Its edit and cancel workflow actions operate on the associated WhatsApp event. Incoming RSVP changes update attendance per event and participant independently of the conversation. |
| Admin Assistant | From an enrolled group, `/admin channel-post` prepares text for the Channel authorized in that scope’s `flowChannelId`. Publication requires the actor’s send permission and the bot’s current Channel publishing rights. |
| Admin Assistant | From the parent community, `/admin subgroup-create` and `/admin subgroup-link` collect the subgroup and its visibility. Linking requires the enrolled child in the same scope. The operation reads back membership and visibility. |

Enable the matching `flow/event.create`, `flow/event.edit`, `flow/event.cancel`, `flow/channel.post`, `flow/subgroup.create` or `flow/subgroup.link` on each qualified binding. Removing the entries disables new native sends. Readers for delivered controls and persisted version-one text and poll plans stay available. Account privacy, QR codes, usernames, disappearing defaults, Status audiences and About are managed by the account controls.

## Pixel 7a fixture, 5 December 2026

Test Bot 1 used WhatsApp Business 2.26.47.79 (264707903). Giz.ela used WhatsApp Messenger 2.26.47.82 (264708200). The isolated WABP flow engine and Go companion used the vendored whatsmeow revision `19d61352436f`, Web version `2.3000.1057494323` and PostgreSQL. The fingerprints below are truncated SHA-256 hashes of synthetic flow session IDs.

| Flow | Recipient action and stored result |
|---|---|
| Unchanged Event Manager menu, `07c76ad488f8` | Giz.ela tapped Juniper in the private menu. The Android template-button reply selected the original `fixture-0` value and opened that profile’s place question. |
| Inline form, `91e453d4db9c` | The recipient chose Cobalt, Monday and Friday and submitted the form. The engine stored `{"colour":"blue","days":["mon","fri"]}`. The opt-in confirmation button advanced once. A numeric reply left the typed confirmation open until `CONFIRM` arrived. |
| Conversational form, `0d53089ec494` | With native presentation disabled, the recipient answered the first field. The isolated flow runtime restarted and resumed at the second field. Its answers matched the native run. Each completed flow had three checkpoints, including exactly one for the form. |

The PostgreSQL tests also exercise duplicate and early replies, wrong sender or parent, crashes, changed permissions, subgroup visibility, media receipts and RSVP ordering. The shared-clock test compares Redis server expiry timestamps from simultaneous Go and TypeScript clients. The hosted image smoke uses simulated WhatsApp delivery. New end-to-end Pixel evidence for flow-driven carousel and album delivery, event mutations, Channel posts and subgroup writes is still outstanding. Earlier device results for the underlying operations are recorded with their individual limitations. [Native WhatsApp control evidence](native-whatsapp-controls.md)
