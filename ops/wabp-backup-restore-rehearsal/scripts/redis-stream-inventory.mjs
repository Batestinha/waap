import { canonicalJson, invariant, sha256 } from './production-archive-contract.mjs';

const LIMIT = 100_000;
function pairs(value, required, optional = []) {
  invariant(Array.isArray(value) && value.length % 2 === 0, 'Invalid Redis stream metadata');
  const result = {};
  for (let i = 0; i < value.length; i += 2) {
    const key = Buffer.isBuffer(value[i]) ? value[i].toString('ascii') : value[i];
    invariant([...required, ...optional].includes(key) && !Object.hasOwn(result, key), 'Unsupported or duplicate Redis stream metadata');
    result[key] = value[i + 1];
  }
  invariant(required.every((key) => Object.hasOwn(result, key)), 'Incomplete Redis stream metadata');
  return result;
}
function bytes(value) {
  invariant(Buffer.isBuffer(value), 'Redis stream values must preserve raw bytes');
  return value.toString('base64');
}
function integer(value, nullable = false) {
  if (nullable && value === null) return null;
  invariant(Number.isSafeInteger(value) && value >= 0, 'Invalid Redis stream counter');
  return value;
}
function id(value) {
  invariant(Buffer.isBuffer(value) && /^\d+-\d+$/u.test(value.toString('ascii')), 'Invalid Redis stream ID');
  return value.toString('ascii');
}
function bounded(value) {
  invariant(Array.isArray(value) && value.length <= LIMIT, 'Redis stream inventory exceeds entry bound');
  return value;
}
function byId(left, right) {
  const a = left[0].split('-').map(BigInt);
  const b = right[0].split('-').map(BigInt);
  return a[0] < b[0] ? -1 : a[0] > b[0] ? 1 : a[1] < b[1] ? -1 : a[1] > b[1] ? 1 : 0;
}
function pending(raw, withOwner) {
  return bounded(raw).map((entry) => {
    invariant(Array.isArray(entry) && entry.length === (withOwner ? 4 : 3), 'Invalid stream pending record');
    return withOwner ? [id(entry[0]), bytes(entry[1]), integer(entry[2]), integer(entry[3])] :
      [id(entry[0]), integer(entry[1]), integer(entry[2])];
  }).sort(byId);
}
function entries(raw) {
  return bounded(raw).map((entry) => {
    invariant(Array.isArray(entry) && entry.length === 2 && Array.isArray(entry[1]) && entry[1].length % 2 === 0,
      'Invalid stream entry fields');
    return [id(entry[0]), entry[1].map(bytes)];
  });
}

export function redisStreamValueSha256(fullReply, rangeReply) {
  // FULL COUNT 100001 must prove completeness via all length/PEL counters.
  // The separate XRANGE reply proves every logical entry, including field order.
  const full = pairs(fullReply, ['length', 'radix-tree-keys', 'radix-tree-nodes', 'last-generated-id',
    'max-deleted-entry-id', 'entries-added', 'recorded-first-entry-id', 'entries', 'groups']);
  const content = entries(full.entries);
  invariant(content.length === integer(full.length) && canonicalJson(content) === canonicalJson(entries(rangeReply)),
    'Incomplete or inconsistent Redis stream entries');
  const groups = bounded(full.groups).map((raw) => {
    const group = pairs(raw, ['name', 'last-delivered-id', 'entries-read', 'lag', 'pel-count', 'pending', 'consumers']);
    const groupPending = pending(group.pending, true);
    invariant(groupPending.length === integer(group['pel-count']), 'Truncated stream group PEL');
    const consumers = bounded(group.consumers).map((rawConsumer) => {
      const consumer = pairs(rawConsumer, ['name', 'seen-time', 'pel-count', 'pending'], ['active-time']);
      const consumerPending = pending(consumer.pending, false);
      invariant(consumerPending.length === integer(consumer['pel-count']), 'Truncated stream consumer PEL');
      // seen/active/idle telemetry is not delivery authority and changes with time
      // or Redis versions. Absolute PEL delivery times and counts ARE authority.
      return { name: bytes(consumer.name), pending: consumerPending };
    }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
    invariant(new Set(consumers.map((consumer) => consumer.name)).size === consumers.length, 'Duplicate stream consumers');
    const flattened = consumers.flatMap((consumer) => consumer.pending.map((entry) =>
      [entry[0], consumer.name, entry[1], entry[2]])).sort(byId);
    invariant(canonicalJson(flattened) === canonicalJson(groupPending), 'Stream group and consumer PEL ownership differs');
    return { name: bytes(group.name), lastDeliveredId: id(group['last-delivered-id']),
      entriesRead: integer(group['entries-read'], true), lag: integer(group.lag, true), pending: groupPending, consumers };
  }).sort((a, b) => a.name.localeCompare(b.name, 'en'));
  invariant(new Set(groups.map((group) => group.name)).size === groups.length, 'Duplicate stream groups');
  const canonical = canonicalJson({ entries: content, lastGeneratedId: id(full['last-generated-id']),
    maxDeletedEntryId: id(full['max-deleted-entry-id']), entriesAdded: integer(full['entries-added']),
    recordedFirstEntryId: id(full['recorded-first-entry-id']), groups });
  invariant(Buffer.byteLength(canonical) <= 16 * 1024**2, 'Redis stream inventory exceeds byte bound');
  return sha256(`stream\0${canonical}`);
}
