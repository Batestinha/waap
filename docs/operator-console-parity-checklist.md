# Operator Console Parity Checklist

Baseline: `aaaeded` before the Ant/Refine rebuild.

Target: restore first-class operator workflows inside the current Ant/Refine client structure. Do not reintroduce the old single-file console. Keep workflows only when they remain useful, non-conflicting, and safe under the current platform model.

## Status Legend

- `restored`: first-class UI exists in the current Ant/Refine console.
- `partial`: a generic table/form/action runner exists, but the workflow is missing meaningful operator affordances.
- `missing`: no first-class UI in the current console.
- `retired`: intentionally not restored because it is stale, useless, conflicting, or harmful.

## Parity Items

| Area | Status | Notes |
| --- | --- | --- |
| Remote access saved/effective settings | restored | Dedicated Ant form shows saved/effective settings. |
| Tailscale status/connect/disconnect/start-on-boot/copy URL/logs | restored | Restored as an Ant page section under Remote Access. |
| Platform language selector | restored | Restored with installed locale choices. |
| Language pack generate/check | restored | Restored with explicit confirmation for generation/check. |
| Language source pack install | restored | Restored for platform and scope installs. |
| Language installed pack enable/disable/delete/set global | restored | Restored in installed-pack management. |
| Profile create/start/stop/restart/delete/settings/logs | restored | Current profile drawer keeps these basics. |
| WhatsApp pairing code and QR visibility | restored | Request, unpair, code display, and QR canvas are restored. |
| WA account grouping/profile assignment/name editing | restored | Restored account manager, profile assignment, and naming controls. |
| Group discover/refresh | restored | Restored on Groups page. |
| Group attach/detach to scope and management mode changes | restored | Restored as row actions using the selected current scope. |
| Scope create/delete with cleanup options | restored | Restored on Scopes page. |
| Scope plugin enable/config/quota controls | restored | Restored in scope detail drawer with raw JSON config editing. |
| Scope role controls | restored | Restored in scope detail drawer. |
| Scope language selection/install | restored | Scope language selection and source-pack install are restored. |
| Scope archive policy controls | restored | Restored in scope detail drawer. |
| Subowner list/audit/grant/revoke | restored | Restored under Access. |
| Known account refresh/edit/access plane/scoped role | restored | Restored under Access. |
| Permission grant/revoke/allow/deny/clear | restored | Restored under Access. |
| Permission effective/who-can/why/simulate tools | restored | Restored under Access. |
| Plugin install/update/verify/remove | restored | Current plugin table has basic row actions. |
| Plugin registry add/edit/check/delete | restored | Restored in catalog registries panel. |
| Plugin trust level and force remove | restored | Restored in plugin detail package tab. |
| Plugin safety/health/dependency/database detail panels | restored | Restored in plugin detail drawer. |
| Plugin scope config editor and field controls | restored | Restored in plugin detail scope/config tab. |
| NL assistant provider controls and provider test | restored | Provider test restored; model fields are exposed through plugin scope controls. |
| Official events profile/template/calendar editor | restored | Restored as plugin-specific Ant panels for settings, profiles, templates, and calendar subscription. |
| Chat archive search/browse/export/policy basics | restored | Current archive page keeps core browsing/export/policy. |
| Chat archive metrics/database attention/community grouping | restored | Restored around the archive conversations tab. |
| Chat archive author/limit filters and JSON/date export | restored | Restored author/limit inputs and HTML/TXT/JSON export with date range. |
| Audit and outbox table/show/retry | restored | Current observability page keeps this. |
| Raw action runner and command/catalog views | restored | Current developer page keeps these. |

## Restoration Order

1. Shared action and mutation helpers. `restored`
2. Access and permissions workflows. `restored`
3. Groups and scopes workflows. `restored`
4. Plugin management depth. `restored`
5. WhatsApp session/profile controls. `restored`
6. Remote access and language workflows. `restored`
7. Chat archive polish and official events editor. `restored`
