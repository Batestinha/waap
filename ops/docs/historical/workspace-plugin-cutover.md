# Workspace plugin cutover

Integration Manager owns the Workspace connection, website account access and sensitive code delivery. Calendar owns publication for Hub and Gallery, Piwigo owns `/gallery`, and Chat Archive controls external archive access. Community Events can publish through Calendar when both plugins are enabled.

## Activation

1. Deploy Platform migration 089 and the API that returns delivery origins to clients requesting them. Existing clients can continue polling during this step.
2. Prepare the four verified archives, the candidate WABP release, and the previous runtime digest and package inventory. Keep the original connector installation and staged-media volumes mounted. For each account, take its current archive web allowlist from `TOPOMARE_CHATARCHIVE_SCOPE_IDS` and its media and plugin database paths from the same runtime binding.
3. For active standalone Piwigo installations, finish pending uploads and announcements. Supply the Workspace installation's HTTPS endpoint, OIDC issuer, audience, client ID and mounted secret file in the account's `standaloneEndpoint`. The cutover checks the authenticated Gallery capability, timer and announcement configuration and the account's SQLite work ledger. Retain the SQLite database and callback receipts.
4. Drain all processes consuming plugin events or jobs. Run the release command in the candidate runtime environment with the same PostgreSQL, installation, media and database volumes. The command rejects an active plugin consumer. Pass a local release file with this shape, using the published HTTPS asset URLs and exact SHA-256 digests for the four app packages. Include the Community Events archive to update an existing installation in the same transaction. Its database declarations and data version must match the installed package.

```typescript
type Release = {
  installDir: string;
  packages: Array<{ uri: string; checksumSha256: string }>;
  accounts: Array<{
    accountId: string;
    mediaRoot: string;
    pluginDatabaseDir: string;
    archiveScopeIds: string[];
    standaloneEndpoint?: { baseUrl: string; issuer: string; audience: string; clientId: string; clientSecretFile: string; installationId: string };
  }>;
};
```

```sh
npm run -s plugins:workspace-cutover -- activate /release/workspace-split.json
```

5. Record the returned audit receipt ID. The transaction installs exactly one command owner and moves current sessions, receipts and prompt locks. Staged data keeps its original file inode and reference. The SQL transaction commits before the source staging names are removed.
6. Start the candidate services against the original binding. Check bot and console health, the active package IDs and the per-scope settings. If Community Events was omitted, it can be updated independently after the split. Earlier Community Events versions can use the temporary projection alias.

## Rollback

Drain consumers again. If Community Events was upgraded independently, restore its previous reference first. An event update included in the activation receipt rolls back with the other packages. Run the command using the activation receipt, then start the previous qualified runtime and verify account and package readiness.

```sh
npm run -s plugins:workspace-cutover -- rollback RECEIPT_ID
```

Rollback transfers current state, including accepted sends and locks recorded since activation, back to the original connector. Keep the activation receipt, previous installations and both image digests through the deployment's recovery retention period.
