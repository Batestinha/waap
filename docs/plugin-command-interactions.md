# Command audiences and conversations

Core API and plugin SDK 0.4 require each plugin command registration to declare
`invocation` and `interactionPolicy`. Invocation remains an authorization boundary:
`private_only`, `group_only`, or `either`. Moving a conversation does not change
the original invocation, requester, scope, or target permissions.

```ts
router.register('weather', '*', {
  pluginId: 'official.weather',
  plane: 'group_operation',
  invocation: 'group_only',
  interactionPolicy: {
    kind: 'brief',
    conversationAudience: 'requester',
    resultAudience: 'invoking_chat'
  }
}, handler);
```

Choose the interaction kind for the operation, independently of its namespace:

| Kind | Meaning | Group behavior |
| --- | --- | --- |
| `immediate` | All required input is present; return an answer or perform an action. | No clarification prompts are allowed. |
| `brief` | A small ambiguity or confirmation may need resolving. | At most two distinct questions stay in the group; subsequent questions move to PM. |
| `guided` | Collecting details or making several decisions is part of the operation. | Requester-specific workflows start in PM; genuinely shared discussion stays with its declared audience. |

`conversationAudience` identifies who benefits from seeing the intermediate
exchange. `resultAudience` identifies who should receive the command's reply.
Both accept `requester`, `invoking_chat`, or `target_group`. `target_group`
requires a group resolved and authorized by the command guard. A plugin can
publish domain artifacts through its existing authorized publication operations:
for example, event setup receipts are private while the event announcement and
participation poll go to their configured groups.

Use the host flow engine or `promptChoice` for questions. Child flows and
standalone prompts inherit the command conversation. Declare `interactionPolicy`
on a flow definition that can also start from a hook or external action. An
explicit `interactionRole: 'result'` is reserved for shared participation in a
published result, rather than clarification of the requester's command.

The host stores the requester, original chat, result audience, group question
budget, and private-notice receipt. Retrying the same question does not consume
another round. A question is a logical prompt, including its transport parts and
validation feedback; a new question or follow-up consumes a new round. Once a
conversation moves to PM, new questions stay private across child flows and
process restarts. The original result audience remains available.
Jobs enqueued by a command retain its conversation through delayed execution and
child jobs. Recovered standalone prompts pass their stored `commandConversationId`
back to the host so the same notice receipt and clarification budget apply.

Before any PM follow-through from a group, the host awaits a notice in the
original group. This includes direct command replies, prompt prefaces, plugin
message actions, and assistant task questions and approvals. Notice failure
blocks PM delivery. Retries use the same notice delivery key. Private delivery
failure must not expose the form in the group. Plugins must not send their own
duplicate handoff notice or add a group fallback to a classified interaction.

The assistant reads these declarations from the registered command inventory
when preparing or proposing a command. Its invisible internal form answers do
not consume group rounds. Human clarification and approval use ordinary durable
prompts, so PM replies resume the original task without changing its group
authority. A task that includes a personal guided workflow keeps its human
conversation private even if later steps are short.

## Existing plugin classifications

| Plugin | Operations |
| --- | --- |
| Community events | `new`, `edit`, `cancel`, `poll`: guided requester workflow; `status`, `list`, help: immediate invoking-chat reply. |
| Poll assistant | `create` and default creation route: guided requester workflow; lifecycle operations: brief; list/status/actions: immediate. |
| Community subgroups | `create`: guided; pin duration: brief; title/description/unpin: immediate. |
| Piwigo gallery | Upload setup and media collection: guided requester workflow; status/configure: immediate. |
| Workspace connector | Dynamic remote workflows: guided requester workflow; status: immediate. |
| Weather | Brief clarification, answer in invoking chat. |
| Sticker thief | Immediate operations; addressed private deliveries use the host notice gate. |
| DOAS | Brief target/confirmation exchanges, reply in invoking chat. |
| NL assistant | Configuration commands: immediate. Task conversation inherits the prepared commands. |
| Address book sync, permanent member tags, geocoder, group history | No slash commands; no command declarations to infer. |

Deploy the new core and compatible plugin bundles together. Older plugin
registrations without the required classification are rejected instead of
silently acquiring a default interaction policy.

## Coordinated development and release

The external integration lock pins each migrated plugin's exact Git commit, tree,
dependency lock and vendored SDK. Entries with `buildFromSource: true` build and
checksum-verify development archives during `npm run test:fixtures` (Python 3 is
required). Their generated registry uses `fixtures.invalid` URLs and stays in
ignored `.cache`; it is never published or included in the runtime image. This
lets the core and plugin pull requests be validated together before release.

Publish the plugins through their canonical release workflows, then add the real
archive checksums to WABS and switch the fixture lock to those published versions.
Do not deploy SDK 0.4 core against the older 0.3 plugin bundles.
