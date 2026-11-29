# Reporting upcoming posts

The AI Assistant can tell members what the bot will post in their chat, for example reminders, poll closes or digests. It asks every enabled plugin that reports a schedule. A plugin reports through an ordinary assistant read; no new SDK version is required.

## The read

Declare a service method with `access: 'read'` and an `assistantRead` named exactly `<pluginId>.upcoming-posts`:

```ts
methods: [{ name: 'upcomingPosts', access: 'read', assistantRead: {
  name: 'official.example.upcoming-posts',
  descriptionKey: 'official.example.assistant.read.upcomingPosts',
  allowScopeMembers: true
} }]
```

The host checks enablement, the assistant integration and permissions as for any other read. A read without method `requiredPermissions` is authorized by its own name. The host adds that name to the permission catalog when it syncs plugin definitions. Members of the current managed group pass with `allowScopeMembers`, and an operator can still deny the read to one person. The model never sees these reads directly. `assistant.activity.upcoming` calls each eligible one, with a time limit of 8 seconds, and merges the answers.

**Input:** `{ hours?: number, limit?: number, chat?: 'group' | 'private' }`. `hours` is 1–336 and `limit` is 1–20; treat both as upper bounds. Accept unknown future fields rather than rejecting them.

**Which chat:**

- `chat: 'group'` (the default): posts that will appear in the call context's group (`groupWid`). Without a group, answer with no items.
- `chat: 'private'`: posts the requester (`actorIdentityId`) will receive in their private chat with the bot, such as a personal digest.

In a private chat the host asks both ways, and labels the group items. Report only posts for the asked chat.

**Output:** `{ items: Array<{ at, kind, subject, detail? }> }`, at most 50 items:

- `at`: ISO 8601 time the post is due, with an offset.
- `kind`: short label, such as `reminder`, `poll close`, `results` or `digest`.
- `subject`: what it is about, such as the event title or poll question (at most 200 characters).
- `detail`: optional extra, such as `starts 09:00` (at most 300 characters).

Return structured values, not sentences. The host renders them in plain language and adds the feature name. Invalid items are skipped, and an invalid answer counts as "could not check".

## Privacy

Report only what members of the asked chat will see there. Never include private ballots, other members' private messages or anything addressed to a different chat.
