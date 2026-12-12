# Choosing console components

Use the shared dark Ant theme and existing workspace metadata. Keep copy descriptive and give controls visible labels, accessible names and keyboard focus. Leave actions discoverable at small widths. Aim for 4.5:1 contrast for normal text and 3:1 for large text and control boundaries. Verify at 320, 390, 768 and 1440 CSS pixels with keyboard navigation and both en and pt-PT browser preferences.

| Intent | Pattern |
| --- | --- |
| Open a destination | Link with a real URL, including linked EntityRow and MetricTile. Preserve the account, profile and return location when crossing workspaces. Maintain old route aliases. |
| Run a command | Button with a verb. Keep pending, failure and retry at the point of action. Reuse an existing message request ID for an unchanged retry. |
| Switch visible panels | Tabs with an associated panel and keyboard navigation. Use segmented controls for filters over one dataset. |
| Choose an option | Display a single fixed option as text. Prefer radio buttons for short mutually exclusive choices and checkboxes for short independent choices. Allow long lists to be searched. Use ProfilePicker with the relevant scoped options. |
| Edit several strings | Use StringListInput for multiple choices and custom tags. Keep order, limits and stable identifiers. |
| Change a setting | Save routine edits in place. Use a switch for an immediate reversible change. Use checkboxes for decisions applied together on Save. |
| Review consequences | Show the current state and an explicit action. Name the affected account, profile, member or packages, explain what will change and offer Cancel. If a reviewed selection changes, present it again. |
| Choose a layout | Keep ongoing work on a page. Use drawers for short tasks, lists for peers, cards for discovery, trees for hierarchies, and tables for comparison. Give an empty, stale or failed read its own explanation. |

## Acceptance by workspace

| Flow | Check |
| --- | --- |
| 01 Sign in | Retry on failure, provider-appropriate local fields and direct central sign-in. |
| 02 Navigation | Workspace destinations reachable on small screens and by keyboard. |
| 03 Context | The crew default is distinct from an individual account. Escape returns focus to the picker trigger. |
| 04 Find | Chats and Roster share named profile filters, counts and reset. |
| 05 Start | Explain the loaded directory limit and allow an international number. |
| 06 Read and reply | Chat and Settings tabs, compact history controls, correct eligible sender and fallback explanation. |
| 07 Compose | Attachments and tools, sender-specific drafts, adjacent retry. |
| 08 Forms | Short fixed choices, searchable long choices and constrained custom answers. |
| 09 Crew | Member roles, ordered succession, dissolution and required removal reason. |
| 10 Coverage | Sticky chat names, gap filtering, explicit unchecked state. |
| 11 Assignment | Scoped profile selection and contextual route to Roster. |
| 12 Transfer | Persistent destination label and plan preview. |
| 13 Profiles | Search peers, edit persistent settings in tabs, open short creation tasks in a drawer. |
| 14 Native UI | Identify the active device and input mode. Check compact, expanded and restored displays. |
| 15 Accounts | Four lifecycle destinations with consistent connection names. |
| 16 Connect | Start in the drawer, choose the app directly, continue on the account. |
| 17 Pools | Inventory separate from placement. Verify staged placement checkboxes and Save. |
| 18 Archive | Show account-wide effects, inheritance and per-profile access changes. |
| 19 Plugins | Discovery cards and compact installed or available-version comparisons. |
| 20 Configuration | Maintain profile across tabs. Explicit Enable or Disable for confirmed changes, immediate switch for a source. |
| 21 Tools | Fixed context as text, searchable targets and visible destination context. |
| 22 Updates | Versions and automatic exemptions included in manual review. |
| 23 Structured data | Minute-resolution time input, movement controls, dependency-aware removal. |
| 24 Attention | Global counts and filtered results remain distinct. Dismiss stays reversible. |
| 25 Work and activity | Explain unavailable profile fallback, clear filters and expose read failures. |
| 26 Diagnostics and statistics | Shared metrics, recognizable links and consistent Test terminology. |
| 27 AI routing | Explain installation-wide preview until profile selection. Support language tags beyond suggestions. |
| 28 Language packs | State selected account and install intent. Check only never requests installation. |

Run `node tests/consoleFlows.cjs <client-dist> [screenshot-directory]` with Chromium available via `CHROME_BIN`. Use `WIDTHS=320,390,768,1440 EXTENDED=1 COMPONENTS=1 LANG_TEST=pt-PT` for the wider sweep. All requests are intercepted. The sample data cannot exercise deployment health, Android rendering, delivery, or real permissions.
