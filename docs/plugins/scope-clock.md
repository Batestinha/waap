# Scope and resource clocks

A scope's optional IANA timezone inherits from its nearest configured parent, then UTC. Locale never implies a timezone. The console returns the configured timezone, effective timezone and inheritance source. Scope export includes this metadata; duplication copies the stored timezone together with locale when `copyLanguage` is selected. Existing UTC deadlines are not recalculated when scope settings change.

Plugin command, hook, service and job contexts expose `clockFor(scopeId, context?)`. A resolved clock is an immutable snapshot with `timezone`, `format`, `parseLocalDateTime` and `localDate` helpers. New resolutions observe subsequent changes. The platform validates scope/account ownership before resolving a clock.

Plugins declare existing default timezone configuration paths through `scopeClock.timezoneConfigPaths`. Individual and batched configuration resolution apply these derived defaults after inheritance and before schema validation, preserving the stored legacy values. Explicit resource timezones must not be listed as default configuration paths.

A resource that owns a group can declare `scopeClock.providesGroupTimezones: true` and implement `resolveGroupTimezone({ scopeId, groupWid, databases })`. The provider reads its own account-isolated database and returns `{ timezone, resourceId }` only for the exact scope and group it owns. Invalid or ambiguous bindings fail closed. Disabled providers do not supply group clocks.

Commands, hooks, service calls and group jobs carry their authorized scope and group through an isolated async context. A provider's explicit resource timezone overrides the inherited default only within that context. Unrelated groups and scope administration continue to use the scope clock. Passing an explicit context to `clockFor` resolves a targeted resource; passing `{}` requests the scope clock alone. A context for a different scope is rejected. Provider implementations must not call `configFor` or `clockFor` while resolving a group, which would recurse.

Events infer their IANA timezone from the coordinates of the place selected in the existing geocoder disambiguation step, or retain their configured fixed-location timezone. There is no separate timezone question. The event stores that location timezone and materializes its entered local date and time there. Scope changes never rewrite existing event timestamps or timezone snapshots. Event-local schedules and group actions use the event clock. General scope activity uses the scope clock.
