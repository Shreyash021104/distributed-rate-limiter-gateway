-- Writes or removes one temporary per-client override, and tidies the hash.
--
-- KEYS[1]  the overrides hash (one key, so this runs on one Redis Cluster slot)
-- ARGV[1]  "set" or "del"
-- ARGV[2]  field: "<route>:<tier>:<client>", the same string the limiter keys on
-- ARGV[3]  JSON value for "set" (must carry expiresAt in epoch ms); ignored for "del"
-- ARGV[4]  now, epoch ms (the gateway's clock, as for the limiter scripts)
--
-- Redis 7.0 has no per-field expiry (HEXPIRE arrived in 7.4), so expired
-- entries are dropped here on every write, and the whole hash is given a
-- PEXPIREAT at the latest expiry still in it. Done atomically so two
-- operators writing at once cannot set an expiry that cuts the other's
-- override short.
--
-- Returns 1 when the field existed before this call, 0 otherwise.

local key = KEYS[1]
local mode = ARGV[1]
local field = ARGV[2]
local now = tonumber(ARGV[4])

local existed = redis.call('HEXISTS', key, field)
if mode == 'set' then
  redis.call('HSET', key, field, ARGV[3])
else
  redis.call('HDEL', key, field)
end

local all = redis.call('HGETALL', key)
local latest = 0
for i = 1, #all, 2 do
  local ok, entry = pcall(cjson.decode, all[i + 1])
  local expires = ok and type(entry) == 'table' and tonumber(entry.expiresAt) or nil
  if expires == nil or expires <= now then
    redis.call('HDEL', key, all[i])
  elseif expires > latest then
    latest = expires
  end
end

if latest > 0 then
  redis.call('PEXPIREAT', key, latest)
end
return existed
