import { redisValueSha256 } from './production-archive-contract.mjs';
import { redisStreamValueSha256 } from './redis-stream-inventory.mjs';

// Fixed read-only commands. Never interpolate input values into Lua source.
export const REDIS_OBSERVE = `
local key = KEYS[1]
local kind = redis.call('TYPE', key).ok
local expiry = redis.call('PEXPIRETIME', key)
local value = false
if kind == 'string' then
  if redis.call('STRLEN', key) > 16777216 then return redis.error_reply('inventory_bound') end
  value = {redis.call('GET', key)}
elseif kind == 'list' then
  if redis.call('LLEN', key) > 100000 then return redis.error_reply('inventory_bound') end
  value = redis.call('LRANGE', key, 0, -1)
elseif kind == 'set' then
  if redis.call('SCARD', key) > 100000 then return redis.error_reply('inventory_bound') end
  value = redis.call('SMEMBERS', key)
elseif kind == 'hash' then
  if redis.call('HLEN', key) > 100000 then return redis.error_reply('inventory_bound') end
  value = redis.call('HGETALL', key)
elseif kind == 'zset' then
  if redis.call('ZCARD', key) > 100000 then return redis.error_reply('inventory_bound') end
  value = redis.call('ZRANGE', key, 0, -1, 'WITHSCORES')
elseif kind == 'stream' then
  if redis.call('XLEN', key) > 100000 then return redis.error_reply('inventory_bound') end
  value = {redis.call('XINFO', 'STREAM', key, 'FULL', 'COUNT', 100001),
    redis.call('XRANGE', key, '-', '+', 'COUNT', 100001)}
elseif kind ~= 'none' then return redis.error_reply('unsupported_inventory_type') end
return {kind, expiry, redis.call('TIME'), value}
`;

export async function observeRedisKey(client, key) {
  const reply = await client.callBuffer('EVAL_RO', REDIS_OBSERVE, 1, key);
  const type = reply[0].toString('ascii');
  const observedAtMs = Number(reply[2][0]) * 1000 + Math.floor(Number(reply[2][1]) / 1000);
  const actual = type === 'none' ? null : { type, expiresAtMs: reply[1] === -1 ? null : reply[1],
    valueSha256: type === 'stream' ? redisStreamValueSha256(reply[3][0], reply[3][1]) : redisValueSha256(type, reply[3]) };
  return { actual, observedAtMs };
}
