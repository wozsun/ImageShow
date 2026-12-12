// The small FIFO index tracks batch IDs only. Consumed and expired fields
// disappear independently, and a write never renews an older batch's TTL.
export const saveDraftHistoryScript = `
local key, id, body = KEYS[1], ARGV[1], ARGV[2]
local seconds, budget, limit = tonumber(ARGV[3]), tonumber(ARGV[4]), tonumber(ARGV[5])
local ids = cjson.decode(redis.call('HGET', key, 'index') or '[]')
local kept = {id}
local bytes = #body
for _, old in ipairs(ids) do
  local size = redis.call('HSTRLEN', key, old)
  if size > 0 and old ~= id then
    if #kept < limit and bytes + size <= budget then
      table.insert(kept, old)
      bytes = bytes + size
    else
      redis.call('HDEL', key, old)
    end
  end
end
return redis.call('HSETEX', key, 'EX', seconds, 'FIELDS', 2, id, body, 'index', cjson.encode(kept))
`;
