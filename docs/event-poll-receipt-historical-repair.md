# Historical Event Poll Receipt Repair

Use `events:repair-poll-receipts` only after the receipt-ordering transport and archive migration are live. The tool reads the authoritative whatsmeow revision history and a Community Events SQLite database. It never sends WhatsApp messages or changes `event_group_participants`.

Before applying a repair, create and verify a full backup containing the platform and whatsmeow PostgreSQL dumps, Redis, plugin SQLite databases, and configured runtime paths.

Run the global read-only scan:

```bash
npm run events:repair-poll-receipts -- --mode scan
```

Generate a deterministic event plan:

```bash
npm run events:repair-poll-receipts -- \
  --mode plan \
  --event-id <event-id> \
  --cutoff <canonical-UTC-timestamp>
```

The plan, apply and check modes find the event's Community Events database under `PLUGIN_DATABASE_DIR`; pass `--plugin-database-file <path>` to name the SQLite file instead.

Review the event, poll generation, coverage boundary, before/after attendance, snapshot digests, participant-ledger digest, projected vote evidence, and conflict revisions. Apply only that exact plan digest:

```bash
npm run events:repair-poll-receipts -- \
  --mode apply \
  --event-id <event-id> \
  --cutoff <canonical-UTC-timestamp> \
  --expected-plan-sha256 <plan-sha256>
```

Apply is idempotent. It atomically persists the recovered cutoff, replaces the complete immutable event vote snapshot, and writes a deterministic local receipt. It then creates the matching deterministic central audit receipt. Exact retries verify both receipts and current state without rewriting the snapshot.

Verify both receipts and the protected participant ledger:

```bash
npm run events:repair-poll-receipts -- \
  --mode check \
  --event-id <event-id> \
  --cutoff <canonical-UTC-timestamp>
```

If any event lifecycle field, poll identity, cutoff, vote digest, identity mapping, participant digest, or central receipt differs from the reviewed evidence, the tool fails closed.
