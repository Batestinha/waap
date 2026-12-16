# Running a bot without groups

Open **Bots → Bot settings** as a full operator. Create a bot and a profile.
Choose the profile under the surfaces the bot should serve and enable the
installed plugins you need. Editing a shared profile changes every assignment.
Use **Copy** for an independent set of settings. A copy keeps the parent
link, plugin configuration, language settings and AI locality policy. It
starts without chat assignments, plugin data or voices.

| Surface | Setup | Inputs |
| --- | --- | --- |
| Bot-wide tasks | Assign a profile. No phone is needed. | Console **Run**, a scheduled CLI invocation or an integration invocation |
| Message yourself | Link a sender and assign a self profile. | A command from the primary phone or a quoted prompt. Ordinary notes require explicit consent for each plugin. |
| Private messages | Choose an explicit personal profile or enable the public PM fallback. | Incoming PMs. A private opt-out excludes the sender. Public PMs start off. |
| Group or community | Enrol the chat and assign a profile. | Messages in that unit, subject to the selected sender and crew. |

The personal assistant is optional. Its text-only path uses the profile's AI
settings and the voice for this bot and unit. It has no group tools, archive
access or operator privileges. Self-chat does not grant management permissions.
Enabling ordinary notes for the assistant may send them to the configured AI
provider. Leave that switch off to use only explicit requests.

## Authoring

See the [four examples](../examples/bot-plugins/examples.ts). Each example
is a separate entrypoint. Export one object as the package default and use
the public SDK types from `@waaps/plugin-sdk`. Include the ordinary package
metadata, description, entrypoint and member subscriptions, even when the
subscriptions list is empty. The runtime and package manifests must agree.

```json
{
  "kind": "bot",
  "coreApiRange": "^0.3.98",
  "execution": { "version": 1, "environments": ["self"] }
}
```

Declare the same execution block on the waaps version. Existing
`managed_group` releases keep their current contracts. Execution v1
supports scoped storage and plain text responses. It cannot combine those
with legacy runtime registration hooks or privileged operations. Installed
modules are trusted code in the host process. The SDK is not a sandbox.

Implement `onExecution(context)`. The host selects the bot, unit, profile
and optional actor and conversation. Store operational data with
`context.storage`. The host keys records by bot, unit, plugin and key.
Changing the profile or sender preserves them. To handle a quoted answer
in self-chat, return a reply with `expectReply: true`. For a private follow-up
to group work, return a reply containing `{continuation}` and set
`continuePrivatelyWith` to a declared command. The generated command is
valid for one use by the original participant within 30 minutes. The host
rechecks membership and assignments before use. A claim is consumed even
if the handler subsequently fails. For critical workflows, make effects
idempotent and provide a way to start again.

Use the application environment and the same database and plugin installation
paths as the console to run a task from a scheduler. The command invokes one
plugin once. Replace the two identifiers with the bot ID and plugin ID.

```sh
node dist/src/tools/botTask.js BOT_ID PLUGIN_ID background
node dist/src/tools/botTask.js BOT_ID PLUGIN_ID integration
```

## Sender replacement

Link a fresh, unassigned account. Check membership and use the existing
community and plugin data transfer tools first for legacy deployments.
Finish pending conversations, stop both senders and wait for runtime leases
to expire. Select the replacement in **Bot settings** and confirm. Verify
the displayed name and picture in WhatsApp separately. The host retains
the bot ID, bot-wide unit, profile routes, plugin records and voices.
Authentication, trust, contact history and sender limits stay with the
account. Revalidate learning consent and sender-specific settings.

A deployment using account-bound plugin databases, crew-specific admission
records or queued legacy jobs must reconcile these before cutover. This
screen does not migrate files, replay deliveries, drain workers or change
WhatsApp profile pictures. See the [migration register](domain-audit.md).
