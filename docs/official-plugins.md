# Official plugins

WABP's core manages accounts, groups, communities, scopes, permissions,
conversations, jobs and the console. Community features come as plugins:

- **Bundled:** AI Assistant (`official.nl-assistant`) ships inside the image,
  under `src/plugins/official/nl-assistant`.
- **Everything else** lives in its own repository and is published in the
  [WABS registry](https://github.com/Batestinha/wabs). You install it from the
  console (Plugins → Library & store → **WABS · Plugin store**), then enable and configure it per scope.

Opening the catalog downloads only metadata. Installing or updating a plugin
downloads its immutable release archive and checks its SHA-256 checksum first.
WABS lists the versions and the core API range each release needs; see
[Plugin store](plugin-store.md).

## The plugins

| Plugin | ID | What it does |
| --- | --- | --- |
| [Address Book Sync](https://github.com/Batestinha/wabp-plugin-address-book-sync) | `official.address-book-sync` | Saves group members to the bot's WhatsApp contacts once it learns their names; retries pending contacts and repairs labels it saved before. |
| [Archive Courier](https://github.com/Batestinha/wabp-plugin-send-group-history) | `official.send-group-history` | Privately sends readable group archives: automatically to newcomers, or on request to an eligible recipient. |
| [Calendar](https://github.com/Batestinha/wabp-plugin-workspace-calendar) | `official.workspace-calendar` | Publishes a community's event schedule to the Workspace calendar feed. |
| [Chat Archive](https://github.com/Batestinha/wabp-plugin-chat-archive) | `official.chat-archive` | Decides who may read which retained chats on the archive website, and what `/chatarchive` offers. |
| [Community Events](https://github.com/Batestinha/wabp-plugin-community-events) | `official.community-events` | Creates and edits events, tracks attendance with polls, and manages event groups and announcements (`/event`). |
| [Geocoder](https://github.com/Batestinha/wabp-plugin-geocoder) | `official.geocoder` | Service-only: turns place names into coordinates, time zones and map links for other plugins. |
| [Group Administration Assistant](https://github.com/Batestinha/wabp-plugin-community-admin) | `official.community-admin` | Membership, join requests, group settings, subgroups, rules and moderation: reports, warnings, suspensions and expulsions (`/admin`). |
| [Integration Manager](https://github.com/Batestinha/wabp-plugin-workspace-connector) | `official.integration-manager` | Connects the bot to a Workspace: account registration and linking (`/register`), and requests, replies and notices for the enabled integrations (`/workspace`). |
| [Onboarding & Updates](https://github.com/Batestinha/wabp-plugin-onboarding) | `official.onboarding` | Private welcomes with the group rules, a welcome gate and group, the late welcome, and update editions in an updates group (`/updates`, `/onboarding`). |
| [Piwigo](https://github.com/Batestinha/wabp-plugin-piwigo-gallery) | `official.piwigo-gallery` | Members upload photos and videos to Piwigo albums with `/gallery`. |
| [Poll Assistant](https://github.com/Batestinha/wabp-plugin-poll-assistant) | `official.poll-assistant` | Polls for decisions, surveys and quantity totals, in the group or privately, with configured follow-up actions (`/poll`). |
| [Sticker Thief](https://github.com/Batestinha/wabp-plugin-sticker-thief) | `official.sticker-thief` | Collects stickers shared in enabled groups or found in their archives; members request them or subscribe to digests (`/stickers`). |
| [Sticky Member Tags](https://github.com/Batestinha/wabp-plugin-community-permanent-member-tag) | `official.community-permanent-member-tag` | Keeps the bot's own WhatsApp member tag the same across selected groups. |
| [Weather](https://github.com/Batestinha/wabp-plugin-weather) | `official.weather` | Current weather and forecasts with `/weather`, plus marine conditions and tides for supported Portuguese stations. |

Integration Manager kept the repository of the plugin it replaced, so its
repository is still named `wabp-plugin-workspace-connector`.

### Superseded plugins

WABS still lists these so existing installations can migrate. Each entry names
its successor in `supersededBy`; don't install them in new setups.

| Plugin | ID | Replaced by |
| --- | --- | --- |
| Moderation | `official.moderation` | Group Administration Assistant |
| Community Subgroups | `official.community-subgroups` | Group Administration Assistant |
| Workspace Connector | `official.workspace-connector` | Integration Manager, together with Calendar, Piwigo and Chat Archive |

## How they work together

Plugins never call each other's code. A plugin offers **services**: versioned
methods declared in its manifest (`services`). Another plugin calls them through
`context.services.call(...)`, and only when both are enabled in the scope. A
plugin also declares the peers it can work with (`integrations`), and the
console shows them under **Supports**. Every plugin must keep working when a
peer is missing, disabled or older. A hard requirement is declared separately
in `dependencies`: Weather needs Geocoder, and Calendar needs Integration
Manager 1.3 or later.

| Service | Offered by | Used by |
| --- | --- | --- |
| `official.geocoder.v1` | Geocoder | Community Events (event places and time zones), Weather (named places) |
| `official.weather.v2` | Weather | Community Events (forecasts and tides in event messages) |
| `official.community-admin.standings.v1` | Group Administration Assistant | Chat Archive, Integration Manager and Onboarding & Updates, each deciding what an active suspension or expulsion means for it |
| `official.community-admin.rules.v1` | Group Administration Assistant | Onboarding & Updates (the published group rules in welcomes and updates) |
| `official.community-subgroups.v1` | Group Administration Assistant | Community Events (each event's own subgroup), Onboarding & Updates (its welcome and updates groups) |
| `official.onboarding.managed-groups.v1` | Onboarding & Updates | Archive Courier (no archive of the welcome group for newcomers, unless set) |
| `official.chat-archive.access.v1` | Chat Archive | The host: the archive website asks it who may read what |
| `official.poll-assistant.*` | Poll Assistant | Community Events (attendance and scheduling polls) |
| `official.community-events.*` | Community Events | Piwigo (an event's date and place for an album), Group Administration Assistant (event-owned subgroups) |
| `official.integration-manager.*` | Integration Manager | Piwigo, Calendar, Community Events and Archive Courier (Workspace capabilities, verified links and projections) |
| `official.workspace-calendar.*` | Calendar | Community Events (published event schedules) |

Members manage their own opt-ins with `/subscriptions`. Archive Courier
(`history`), Sticker Thief (`digest`) and Calendar (`calendar`) offer them,
through each plugin's `*.subscriptions.v1` service.

## What the host owns

Plugins use the host only through the versioned `@wabs/plugin-sdk`
(`packages/plugin-sdk`), and each package declares the core API range it needs
(`coreApiRange` in `wa-plugin.json`). The host owns:

- the WhatsApp transport;
- authorization;
- durable jobs;
- scope clocks;
- the operator console's renderers.

Plugins contribute declared commands, hooks, services, controls, console panels
and bounded console operations, and request side effects as controlled actions.
See [Plugin runtime](plugin-runtime-v0.2.md) and
[the console's plugin vocabulary](operator-console-control-catalog.md#plugin-console-vocabulary).

Scope clocks resolve the selected scope's time zone, then its nearest
configured ancestor, then UTC. Community Events infers an event's IANA time zone
from the coordinates chosen with Geocoder. An event group's operations use that
time zone; existing UTC deadlines and stored event time zones stay as they were.

## Migration and tests

Installations from before WABS adopted the published packages in place. Plugin
IDs, scope settings, enablement, plugin databases and queued work were kept.
The [previous plugin reference](historical/official-plugins-before-wabs.md)
describes the earlier in-image model and the retired plugins, for reading old
releases and settings.

Integration tests use the exact repository commits and archive versions in
`tests/fixtures/official-plugins.lock.json`. `npm test` prepares them; run
`npm run test:fixtures` first if you invoke Vitest directly. The prepared
sources live in the ignored `.cache` directory and never enter an image.
