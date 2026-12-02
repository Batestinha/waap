# Command audiences and conversations

Since core API 0.3.37, a plugin command registration or flow definition may declare
`interactionPolicy`. Invocation remains a separate authorization boundary
(`private_only`, `group_only` or `either`). Moving a conversation never changes the
original invocation, requester, scope or target permissions.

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

| Kind | Meaning | Group behaviour |
| --- | --- | --- |
| `immediate` | All required input is present; return an answer or perform an action. | No clarification prompts are allowed. |
| `brief` | A small ambiguity or confirmation may need resolving. | At most two distinct questions stay in the group; later questions move to PM. |
| `guided` | Collecting details or making several decisions is part of the operation. | Requester-specific workflows start in PM; genuinely shared discussion stays with its declared audience. |

`conversationAudience` says who benefits from seeing the intermediate exchange.
`resultAudience` says who receives the command's reply. Both accept `requester`,
`invoking_chat` or `target_group`. `target_group` requires a group that the command
guard resolved and authorized. A plugin still publishes domain artifacts through its
existing authorized operations. For example, an event setup receipt is private, while the
event announcement and its participation poll go to their configured groups.

## Declared and undeclared commands

The policy is optional, so plugins migrate one at a time.

- **Declared:** the host enforces everything below.
- **Undeclared:** the command behaves exactly as before. It keeps its interaction
  profile, sends its own notices and keeps its own private-delivery fallbacks.

`effectiveInteractionPolicy(metadata)` reports the policy that the profile implies, and
the operator console shows it with `interactionPolicyDeclared: false`:

| Conversation mode | Implied policy |
| --- | --- |
| `same_chat` | `guided`, conversation and result in the invoking chat |
| `private_chat`, `group_to_private` | `guided`, conversation and result with the requester |
| `group_ack_then_private` | `guided`, conversation with the requester, result in the invoking chat |
| `silent` | `immediate` in the invoking chat |

When you declare a policy, remove the plugin's own handoff notice and any group fallback
for the classified interaction. The host sends the notice, and a duplicate would confuse
the group. Require the declaration in migrated code with `PluginCommandMetadata`.

## What the host enforces

Use the host flow engine or `promptChoice` for questions. Child flows and standalone
prompts inherit the command conversation. Declare `interactionPolicy` on a flow definition
that can also start from a hook or an external action. Use `interactionRole: 'result'`
only for shared participation in a published result, not to clarify the requester's
command.

A declared policy never moves a flow whose definition says `context: 'group'`. That flow
and every prompt it opens stay outside the command conversation, in the group, as before.
Make such a flow `either` or `private` before declaring a guided policy for the command
that starts it.

The host stores the conversation in `CommandConversation`:
- the requester and the original chat;
- the result audience;
- the group question budget;
- the private-notice receipt.

Questions and the budget:
- Retrying the same question does not consume another round.
- A question is one logical prompt, including its transport parts and validation feedback. A new question or a follow-up consumes a new round.
- Once a conversation moves to PM, new questions stay private across child flows and process restarts.
- The original result audience remains available.

Jobs that a command enqueues keep its conversation through delayed execution and child
jobs. Recovered standalone prompts pass their stored `commandConversationId` back to the
host, so the same notice receipt and clarification budget apply.

Before any PM follow-through from a group, the host awaits a notice in the original group
(`core.conversation.continuePrivate`). This covers:
- direct command replies;
- prompt prefaces;
- plugin message actions;
- direct transport sends.

Other rules:
- If the notice fails, PM delivery is blocked.
- Retries reuse the same notice delivery key.
- A failed private delivery never exposes the form in the group.
- Plugins must not add a group fallback to a classified interaction.

## Assistant tasks

An assistant task requested in a group has its own conversation with the requester.

- **Default:** a task is brief. It asks at most two questions in the group, counting a
  proposal awaiting approval as a question. Before the next question it announces the move
  in the group and continues in the requester's private chat.
- **Tasks about a command:** a task that prepares or proposes a command takes that
  command's policy, declared or implied.
  - A personal guided workflow keeps the whole exchange private from its first question.
  - An unmigrated same-chat command keeps the exchange in the group, as before.

A private answer resumes the task with its original group context, so the group's
authority does not change.

Results:
- A personal guided task gives its result to the requester privately, once its
  conversation has moved there.
- Other tasks answer where they were asked.
- A result never starts a move on its own.

The plugin's own publications, such as an event announcement or a poll, still go to
their groups. Commands the assistant runs keep their own interaction handling unless they
declare a policy; then they continue the task's conversation.

Once the conversation has moved, the model is told that its words reach the requester
privately. It then neither writes "here in the group" nor asks for a quote and a mention.

A question that only takes free text accepts any reply, numbers included.

A person has one active private flow at a time, and a flow the assistant drives for them
counts. So that a stalled task cannot hold that flow:
- In their private chat, `/cancel` also stops a flow the assistant runs for them.
- A task that runs out of turns says so plainly, stops, and closes the flows it started.

A task requested in a private chat is unchanged.

## Proposed classifications for migration

These classifications come from the original design (11-16). Check each one against the
plugin's current commands when you migrate it.

By 12-02 the installed releases of Group Administration Assistant, Community Events,
Integration Manager, Poll Assistant, Sticker Thief and Weather declare policies for some
or all of their commands; Piwigo declares none yet.

| Plugin | Operations |
| --- | --- |
| Community events | `new`, `edit`, `cancel`, `poll`: guided requester workflow. `status`, `list`, help: immediate invoking-chat reply. |
| Poll assistant | `create` and the default creation route: guided requester workflow. Lifecycle operations: brief. List, status, actions: immediate. |
| Group Administration Assistant (subgroups, DOAS) | Subgroup `create`: guided. Pin duration: brief. Title, description, unpin: immediate. DOAS target and confirmation exchanges: brief, reply in the invoking chat. |
| Piwigo gallery | Upload setup and media collection: guided requester workflow. Status, configure: immediate. |
| Integration Manager (formerly Workspace Connector) | Dynamic remote workflows: guided requester workflow. Status: immediate. See [integration command interactions](integration-command-interactions.md). |
| Weather | Brief clarification, answer in the invoking chat. |
| Sticker thief | Immediate operations. Addressed private deliveries use the host notice gate. |
| Address book sync, permanent member tags, geocoder, group history | No slash commands to classify. |
