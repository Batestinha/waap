# Workspace connector contracts

This package is the canonical, application-neutral protocol shared by WABP and
Workspace implementations. Protocol v1 remains frozen for the live calendar
connector. Protocol v2 is additive and supplies routed conversations, ambient
events, cancellable sessions, streamed media grants, ordered outbound media,
and scope-directory projections.

Catalog `digestSha256` is the lowercase SHA-256 of
`workspaceConnectorCatalogDigestPreimage(catalog)`: canonical JSON with the
digest field omitted. Consumers must reject catalogs whose digest, revision,
capability references, or command namespaces fail validation.

The checked-in `fixtures/v2` messages are known answers. Every packaged or
vendored consumer must parse these exact files and verify the catalog digest.
