# Workspace connector contracts

Current package version: 1.0.0 (wire protocol v2).

This package is the canonical, application-neutral protocol shared by WABP and
Workspace implementations. Protocol v1 remains frozen for the live calendar
connector. Protocol v2 is additive and supplies routed conversations, ambient
events, cancellable sessions, streamed media grants, ordered outbound media,
and unit-directory projections. Package release 0.3.0 keeps wire protocol v2
and additively permits a session to name an interactive
`continuationCapabilityId`; the originating `capabilityId` remains unchanged.

Catalog `digestSha256` is the lowercase SHA-256 of
`workspaceConnectorCatalogDigestPreimage(catalog)`: canonical JSON with the
digest field omitted. Consumers must reject catalogs whose digest, revision,
capability references, or command namespaces fail validation.

The checked-in `fixtures/v2` messages are known answers. Every packaged or
vendored consumer must parse these exact files and verify the catalog digest.


Version 0.4.0 adds the optional v2 `start_session` delivery action, containing an
interactive capability, unit, bounded session descriptor, prompt and choices.
Consumers opt in with `x-workspace-supported-actions: start_session`; optional
`x-workspace-private-session-units` declares their current unit capability
allowlists. Old consumers must not receive this action. Account policy and
WhatsApp transport details remain outside the neutral contract.

Version 0.5 adds explicit multi-selection to protocol v2: a `choice` action may
set `selectionRule: "MULTIPLE"`; its response is one `choices` input containing
unique `choiceIds`. Existing actions omit the field and retain single-choice
behavior. Deploy a compatible connector before emitting multi-selection menus.

Version 0.7 adds optional `capabilityContext` to v2 invocations and
continuations. The connector obtains it from the enabled capability owner,
and the receiving application validates the payload for its declared kind.
Deploy a compatible Workspace API before sending this field.

Version 0.8 adds an optional `interaction` to v2 command aliases: the capability that owns a
workflow declares the alias's `kind` (`immediate`, `brief` or `guided`), `conversationAudience`
and `resultAudience`. Protocol v2 is unchanged. A declared alias hands the private handoff to the
connector's host: its `actor_private` routes use `fallback: "none"`, and an `immediate` alias asks
nothing and opens no session (`workspaceConnectorInteractionIssues`). Undeclared aliases keep their
behaviour. Aliases parse strictly, so a connector older than 0.8 rejects a catalog that declares an
interaction: deploy every connector at 0.8 or later before a Workspace declares one.

Version 1.0.0 uses management units throughout. Send unitId, unitEvidence and units. Directory digests cover ordered unit records. Delivery targets are identity, unit and unit_chat. Upgrade producers, consumers and persisted directory records together.
