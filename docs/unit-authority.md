# Unit authority

Every serving unit has one responsible party and one default configuration.
Each specialist uses a different configuration owned by the same unit.
Changing a party preserves the unit ID, data, archive links and work history.
A discovered chat has no authority until assigned.

## Domain integrity upgrade

1. Reconcile all active chat, personal and bot assignments using the previous
   release before upgrading. Resolve crew rules, overrides and contested
   ownership. Keep the previous release available for recovery.
2. Check the crew roster, active work, personal exclusions, voice provenance,
   plugin store locations and runtime bindings. Record counts and verify
   a protected database backup. Preserve the active images and plugin stores.
3. Apply the serving views migration first. Compare active coverage per
   binding and chat, personal access and self-chat with the preflight inventory.
   Stop if any active link is missing or any unintended access would open.
4. Switch all runtime and console readers together. Verify the serving
   revision and readiness on every bot. Apply the unit-only migration
   once all former writers are gone. It removes independent routing tables
   and preserves history. An original configuration with a single importing
   unit stays retired under that unit.
5. Verify the console, plugin settings, crew handover, archive replay and
   message access. A paused or unassigned unit must not dispatch work.

## Recovery

Before retiring the old tables, restore the previous coordinated release
if any reader fails. After retirement, stop writers and restore the checked
database backup and matching release together. Reconcile messages and
receipts since the backup before resuming delivery. Never start previous
readers on the contracted database.

## Independent units

From **Management Units → Manage**, choose **Create management unit**. Give the
unit a name and assign a crew or one bot. A **Service** represents a public
or private offering. A **Shared** unit represents a team, organisation or
project. Both can work without a WhatsApp group and start as private drafts.
Each has independent profiles, plugin configuration, data and access rules.
A **Personal** unit belongs to one identity. Create separate named units
for different purposes, even for the same person. **Bot** owns a bot's
background defaults and optional self-chat.

### A reply to anyone who writes first

1. Create a Service. In **Access**, set a unique contact name, choose
   **Anyone who writes first**, enter a default reply and apply access.
2. Optionally enable a private plugin in **Profiles**. A configured reply
   covers messages the enabled plugins leave unanswered. The direct AI
   assistant uses the text-only handler without group or administration tools.
3. In **Access**, set the lifecycle to **Active**. No introductory message
   is sent. A first-time sender with a single eligible service can just type.
   Existing private contexts take priority. Senders can use `/services`
   and `/service NAME` to choose another context. A choice lasts 30
   minutes of inactivity. An explicit private opt-out always wins.

### Admission and relationships

- Select people by identity ID. Invited and approved people can enter
  private units. A block overrides every admission rule. Removing an
  entry restores general admission. Only mark someone verified after
  independently checking their customer status.
- Self-registration requires `/register NAME`. Approval requires
  `/request NAME` and an operator decision. A registration only grants
  access while the policy allows self-registration. Verified-only units
  require an explicit verified grant.
- Public enquiry mode sends the configured text to visitors. They cannot
  invoke plugins. Explicitly authorised members retain normal access.
- Include another unit's direct members as an audience. Membership from
  a group uses the receiving bot's active membership evidence. Public
  visitors and indirect audiences are excluded. The link carries no
  administrative permissions, data or plugin settings.
- A linked group can address additional services with
  `/unit NAME /command`. The chat keeps one owner for normal messages,
  moderation and archiving. The bot must serve both units. Group replies
  are visible to everyone in the chat. A private continuation rechecks
  eligibility and the original channel.
- An active Service or Shared unit can run a task via
  `botTask BOT_ID PLUGIN_ID background UNIT_ID`. Omitting the last
  argument preserves bot-wide task routing. A crew member uses its
  specialist profile when assigned.
- Optional start and end times use the operator's local time and are
  stored in UTC. The end is exclusive. Suspending or archiving a unit
  prevents new conversations and preserves the records. Restore a unit
  by changing its lifecycle. Use the bot runtime controls to stop a whole bot.

### Upgrade

Migration `20261222111500_independent_units` renames the ACCOUNT unit kind
to BOT in place. It keeps existing IDs and profiles. Existing assignments
remain active. Only contacts already accepting strangers become OPEN.
The former personal IDs remain valid. New personal units use independent
IDs and an explicit owner. Deploy the console, workers and bots together
with writers stopped. Use the matched predecessor database and images
for rollback, reconciling new writes before any recovery.
