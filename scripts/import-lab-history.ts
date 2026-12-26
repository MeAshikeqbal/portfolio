/**
 * One-time move of Homecave's track record (uptime rollups, incidents) from Upstash to the lab
 * store (workers/lab-store). About 100 Upstash commands. Delete this, with parseEvent and
 * parseState in lib/lab/incidents.ts and the store's /import route, once it has run.
 *
 *   npx jiti scripts/import-lab-history.ts             dry run: reads Upstash, writes nothing
 *   npx jiti scripts/import-lab-history.ts --execute   imports it (the store refuses a second)
 *
 * Env: UPSTASH_REDIS_REST_URL and _TOKEN (or KV_REST_API_URL and _TOKEN), LAB_STORE_URL,
 * LAB_STORE_TOKEN.
 */
import { lastDays, parseEvent, parseState } from "../lib/lab/incidents"
import type { RecordPayload } from "../workers/lab-store"

const { env } = process
const upstash = env.UPSTASH_REDIS_REST_URL || env.KV_REST_API_URL
const upstashToken = env.UPSTASH_REDIS_REST_TOKEN || env.KV_REST_API_TOKEN
if (!upstash || !upstashToken) throw new Error("Set the Upstash URL and token")

const days = lastDays(new Date())
const response = await fetch(`${upstash.replace(/\/+$/, "")}/pipeline`, {
  method: "POST",
  headers: { authorization: `Bearer ${upstashToken}` },
  body: JSON.stringify([
    ["HGETALL", "lab:state"],
    ["LRANGE", "lab:events", "0", "-1"],
    ...days.map((day) => ["HGETALL", `lab:day:${day}`]),
  ]),
})
const replies = (await response.json()) as { result?: string[]; error?: string }[]
const failed = Array.isArray(replies) ? replies.find((r) => r.error) : replies
if (!response.ok || failed) {
  throw new Error(`Upstash ${response.status}: ${JSON.stringify(failed ?? replies)}`)
}

/** HGETALL's flat [field, value, …], each value converted; unreadable ones are dropped. */
function hash<T>(flat: string[] = [], convert: (raw: string) => T | null): Record<string, T> {
  const out: Record<string, T> = {}
  for (let i = 0; i + 1 < flat.length; i += 2) {
    const value = convert(flat[i + 1])
    if (value !== null) out[flat[i]] = value
  }
  return out
}
const count = (raw: string) => (Number.isFinite(Number(raw)) ? Number(raw) : null)

const [states, events, ...rollups] = replies.map((r) => r.result ?? [])
const record: RecordPayload = {
  states: hash(states, parseState),
  events: events.map(parseEvent).filter((e) => e !== null),
  days: Object.fromEntries(
    days
      .map((day, i) => [day, hash(rollups[i], count)] as const)
      .filter(([, rollup]) => Object.keys(rollup).length > 0),
  ),
}
const recorded = Object.keys(record.days)
console.log(
  `${Object.keys(record.states).length} states, ${record.events.length} events, ` +
    `${recorded.length} days (${recorded[0] ?? "none"} to ${recorded.at(-1) ?? "none"})`,
)

if (!process.argv.includes("--execute")) {
  console.log("Dry run: nothing written. Add --execute to import.")
} else if (recorded.length === 0) {
  throw new Error("Upstash has no record to import")
} else {
  if (!env.LAB_STORE_URL || !env.LAB_STORE_TOKEN) throw new Error("Set the lab store URL and token")
  const imported = await fetch(`${env.LAB_STORE_URL.replace(/\/+$/, "")}/import`, {
    method: "POST",
    headers: { authorization: `Bearer ${env.LAB_STORE_TOKEN}` },
    body: JSON.stringify(record),
  })
  console.log(imported.status, await imported.text())
  if (!imported.ok) process.exitCode = 1
}
