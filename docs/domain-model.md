# WAAP domain model

WAAP hosts bots. A personal notebook, a scheduled integration and a community
organiser are equally valid applications. Group membership is optional. This
document defines the target contract. See [migration status](domain-audit.md)
before relying on a capability in a particular release.

## Ownership and lifetime

| Concept | Authority | Changing or retiring it |
| --- | --- | --- |
| Bot | Stable bot ID, name, optional picture, duties and crew membership | Renaming or disconnecting keeps the same bot. Retire explicitly and reconcile outstanding work first. |
| WhatsApp account | Sender address, authentication, sessions, delivery budget, trust and observed membership | Exactly one assigned account per bot. A spare account can remain unassigned. Keep sender history on replacement. Never copy credentials, membership or contact trust. |
| Bot Profile | Configuration owned exclusively by a unit, including plugins, language and replies | Copy to reuse elsewhere. Reassign users before retiring a profile. |
| Person | Stable human identity and verified communication addresses | Recheck access when addresses, grants or memberships change. |
| Conversation | Where an interaction happens, including PM, self-chat and group chat | Moving to another chat preserves the original workflow's authority and unit. |
| Management unit | Boundary for access and operational data, including bot-wide, personal, group and community work | Reassigning work preserves the unit. Treat erasure as a separate explicit operation. |
| Plugin | Business rules, resource types, commands and storage within authorised boundaries | Disabling stops execution and retains data. Removal follows the plugin's retention contract. |
| Voice | AI Assistant's personality for exactly one bot and one unit | Disable to suspend. Reset only that pair. A profile change or account replacement keeps it. |
| Crew | Coordination and distribution of duties across bots | Changing members changes eligibility for work. Each member keeps its own voice. |

A bot's name and picture are its presentation. The WhatsApp sender identity
(`WaIdentity`) is a transport fact. A runtime binding runs a sender. Neither a
binding nor an address is a durable bot ID. Creating a bot requires a stopped, linked account with a verified WhatsApp identity.
A disconnected sender remains assigned. Replacing it retires the previous
account and keeps its history. Restoring a retired account makes it a spare.
Only an operator can assign it to another bot.

The bot's WAAP name and configured picture are applied to its linked
WhatsApp account after the runtime verifies the connection. When
creating a bot, WAAP can adopt the account's cached WhatsApp picture.
A replacement receives the bot's current presentation. Removing a
picture in WAAP clears it in WhatsApp. If WhatsApp declines an update,
the roster shows the failure and offers a retry.

## Bots and units in the console

**Fleet → Bots** shows each bot once. **Crews** shows each crew and its
members, including bots that serve more than one crew. Standby and private
delivery duties are independent of a bot's role in any particular unit.
**Accounts** shows senders, including spares. **Devices** shows the shared
primary device, Android users and app slots. **Numbers** manages telephony.
Follow the connection map to inspect a bot's assigned account or primary
registration. Stopping a bot does not release the account.

**Management Units → Manage** lists managed and unassigned communities and groups.
Create [Service, Shared and Personal units](unit-authority.md#independent-units) explicitly. Each bot has a dedicated unit for
background tasks and optional self-chat commands. Ordinary notes require
separate plugin consent.

An active unit has exactly one responsible crew or solo bot. Its members
serve every chat in the unit. A generalist uses the default profile.
A specialist uses a different profile owned by that unit. An operator
can import settings as an independent copy. Retired profiles are kept for
reference. Removing a member or changing the responsible party preserves
the unit and its data.

**Chats** opens on a crew. All crew combines group history and keeps
each bot’s private conversations separate. A bot filter shows the groups
only that bot belongs to and its own private conversations. A shared
group retains its sender choice per operator. Changing the sender leaves
the shared history in place.

**Bots → Units → Automatic read receipts** governs group and private
reads independently. When group receipts are enabled, enrolled members
of the responsible crew, including observers, take turns in random order.
Platform pacing defaults to 1–3 seconds before the first read and 3–12
seconds between completed and subsequent reads. Transport limits may
extend the wait. Only the receiving bot reads a private conversation.
Explicitly opening an unread shared group schedules reads across the
participating accounts even when automatic receipts are off.

**Chats → Settings → WAAP** opens the same unit editor. Changes apply
throughout that unit. Community Governor determines the covered chats.
WhatsApp membership, privileges, departures and explicit exclusions remain
specific to the chat and account. The [crew assistance service](crew-assistance.md) reports unresolved duties once for the responsible crew. Individual membership checks remain available in Coverage.

New units start private. An operator can publish a contact name for a group, community, service or shared unit and choose who may contact it.
A sender can use `/services` and `/service NAME` to choose from the public
contacts of the bot. This choice grants no membership or administrator rights.

Account restrictions, local pacing and connection health are separate.
A confirmed companion restriction pauses automation without changing
assignments. A refusal with code 463 alone holds first contact. The account
page shows evidence and timing. A timer does not re-link a device.

## Resolving work

1. Authenticate the initiating actor or scheduled job. Discard history and
   outbound echoes as sources of work. Self-chat requires verified operator
   input and gives no administrative grant.
2. Resolve a continuation before choosing a new context. Match the prompt,
   actor, original bot, plugin and unit. Disambiguate multiple valid choices.
   Recheck access, plugin activation and expiry at dispatch and before effects.
3. For new work, resolve an eligible assignment. Private access is by explicit
   assignment, authorised membership or a unit that accepts public contact.
   An explicit opt-out wins. Self-chat uses the bot unit. A personal PM has its
   own unit. Work without a chat uses a bot-wide assignment.
4. Check current membership, permissions, restrictions, availability and
   the enabled plugins of the effective profile. Keep eligible workflow
   owners first, then specialists, then generalists. Apply pacing and a
   shared work claim across profiles. Use the unit for data and access. An operator
   choosing a profile does not thereby grant every plugin access to every chat.
5. The plugin decides what to do. The host enforces generic capabilities,
   permissions and delivery policy. The assistant retrieves its voice by the
   persistent bot and unit. Permission to learn is an independent decision.

For example, Mag asks a participant a private question about an event in
Topo & Maré. The continuation uses that community's unit and Mag's voice there.
The registration plugin decides which fields to publish. Giz in that same
community and Mag in a different community both learn independently. An
unrelated personal note in the same PM stays outside the registration.

## Compatibility

Legacy `Scope` storage represents a Bot Profile. Existing plugin `unitId`
normally names a unit. Historical equal IDs are an accident of migration.
Never infer one from the other. Keep installed contracts working until their
successors pass upgrade, access, recovery and replay checks.
