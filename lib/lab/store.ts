import "server-only"

import type { Env, Fetch } from "@/lib/live/http"
import type { HeartbeatWrite, RecordPayload, StatusPayload, WriteResult } from "@/workers/lab-store"
import {
  buildIncidents,
  buildUptime,
  entitiesFor,
  lastDays,
  peerDown,
  UPTIME_DAYS,
  type EntityState,
  type LabEvent,
  type LabReliability,
} from "./incidents"
import type { LabHistory, LabNode, LabStatus } from "./types"

export type { WriteResult }

const TIMEOUT_MS = 3000
const BUCKET_MS = 15 * 60_000
const DAY_MS = 86_400_000
/** A node silent this long and back again is logged as a gap ("no data from Tower, 12 min"). */
export const GAP_S = 180

/** The lab store's address and token (workers/lab-store, a Cloudflare Durable Object). */
export function storeConfig(env: Env): { url: string; token: string } | null {
  const { LAB_STORE_URL: url, LAB_STORE_TOKEN: token } = env
  return url && token ? { url: url.replace(/\/+$/, ""), token } : null
}

interface CallOptions {
  fetchImpl: Fetch
  /** Server-render reads: let Next cache the answer for this many seconds. */
  revalidate?: number
  /** Sent as a JSON POST. */
  body?: unknown
}

/** One request to the lab store. Throws when it can't be reached or refuses. */
async function call<T>(
  config: { url: string; token: string },
  path: string,
  { fetchImpl, revalidate, body }: CallOptions,
): Promise<T> {
  const response = await fetchImpl(`${config.url}${path}`, {
    headers: { authorization: `Bearer ${config.token}`, "content-type": "application/json" },
    ...(body !== undefined && { method: "POST", body: JSON.stringify(body) }),
    ...(revalidate ? { next: { revalidate } } : { cache: "no-store" as const }),
    signal: AbortSignal.timeout(TIMEOUT_MS),
  })
  if (!response.ok) throw new Error(`Lab store ${response.status}: ${await response.text()}`)
  return (await response.json()) as T
}

/** One 5-minute history sample. */
export interface Sample {
  t: number
  c?: number | null
  m?: number | null
  i?: number | null
  o?: number | null
  /** CPU °C, GPU %, edge requests/min (only from nodes that report them). */
  tc?: number | null
  g?: number | null
  e?: number | null
  u: 0 | 1
}

const SERIES = ["c", "m", "i", "o", "tc", "g", "e"] as const

/**
 * Stores one heartbeat. `nodes` are the reporting node(s); peers a v2 node sees offline get
 * a down sample. Returns how many nodes were written and the incidents' transitions it logged.
 */
export async function writeHeartbeat(
  nodes: LabNode[],
  signedAt: number,
  now: Date,
  env: Env = process.env,
  fetchImpl: Fetch = fetch,
): Promise<WriteResult> {
  const config = storeConfig(env)
  if (!config) throw new Error("The lab store is not configured")
  const t = now.getTime()
  const entries: HeartbeatWrite["entries"] = nodes.map((node) => ({
    name: node.name,
    report: { ...node, receivedAt: now.toISOString() },
    sample: {
      t,
      c: node.cpu?.pct ?? null,
      m: node.mem?.pct ?? null,
      i: node.net?.inKBps ?? null,
      o: node.net?.outKBps ?? null,
      ...(node.temps?.cpuC != null && { tc: node.temps.cpuC }),
      ...(node.gpu && { g: node.gpu.utilPct }),
      ...(node.edge && { e: node.edge.rpm }),
      u: node.online ? 1 : 0,
    },
    readings: entitiesFor(node),
  }))
  const reporting = new Set(nodes.map((n) => n.name))
  for (const node of nodes) {
    for (const peer of node.peers ?? []) {
      if (!peer.online && !reporting.has(peer.name)) {
        entries.push({
          name: peer.name,
          report: null,
          sample: { t, u: 0 },
          readings: [peerDown(peer.name)],
        })
        reporting.add(peer.name)
      }
    }
  }
  // A gap is longer than the slowest sender's two intervals (the v1 lab reported every 5 min).
  const gap = Math.max(GAP_S, ...nodes.map((n) => (n.interval ?? 300) * 2 + 30))
  const body: HeartbeatWrite = { signedAt, now: t, gap, entries }
  return call<WriteResult>(config, "/heartbeat", { fetchImpl, body })
}

/** The raw reliability record for some UTC days: current states, recent events, rollups. */
export interface LabRecordRaw {
  states: Record<string, EntityState>
  /** Newest first. */
  events: LabEvent[]
  /** One per day, in `days` order. */
  rollups: Record<string, string | number>[]
}

/** `days` are consecutive UTC days, oldest first. */
async function readRecord(
  config: { url: string; token: string },
  days: string[],
  fetchImpl: Fetch,
  revalidate?: number,
): Promise<LabRecordRaw> {
  const raw = await call<RecordPayload>(config, `/record?from=${days[0]}&to=${days.at(-1)}`, {
    fetchImpl,
    revalidate,
  })
  return {
    states: raw.states,
    events: raw.events,
    rollups: days.map((day) => raw.days[day] ?? {}),
  }
}

/**
 * Incidents (30 days, plus anything still going) and 90 days of uptime bars.
 * Null when unconfigured or unreachable; empty lists before the first transition or sample.
 */
export async function readLabReliability(
  env: Env = process.env,
  fetchImpl: Fetch = fetch,
  options: { revalidate?: number; now?: Date } = {},
): Promise<LabReliability | null> {
  const config = storeConfig(env)
  if (!config) return null
  const now = options.now ?? new Date()
  const days = lastDays(now, UPTIME_DAYS)
  try {
    const record = await readRecord(config, days, fetchImpl, options.revalidate)
    return {
      incidents: buildIncidents(record.events, record.states, Math.floor(now.getTime() / 1000)),
      days,
      uptime: buildUptime(record.rollups, days),
    }
  } catch {
    return null
  }
}

/**
 * The raw record for the given UTC days (a month, for the monthly report), uncached. Throws
 * when the store can't be reached, so a cron run fails loudly; null when it isn't configured.
 */
export async function readLabDays(
  days: string[],
  env: Env = process.env,
  fetchImpl: Fetch = fetch,
): Promise<LabRecordRaw | null> {
  const config = storeConfig(env)
  if (!config) return null
  return readRecord(config, days, fetchImpl)
}

/** 15-minute buckets over the last 24h, averaged; availability from the up/down samples. */
export function summarizeHistory(
  samples: Sample[],
  now: Date,
): { history: LabHistory; availability24h: number | null } {
  const end = now.getTime()
  const start = end - DAY_MS
  const count = DAY_MS / BUCKET_MS
  const buckets = Array.from(
    { length: count },
    () =>
      Object.fromEntries(SERIES.map((k) => [k, [] as number[]])) as Record<
        (typeof SERIES)[number],
        number[]
      >,
  )
  let up = 0
  let seen = 0
  for (const s of samples) {
    if (!(s.t > start && s.t <= end)) continue
    seen += 1
    up += s.u
    const b = buckets[Math.min(count - 1, Math.floor((s.t - start) / BUCKET_MS))]
    for (const key of SERIES) {
      const v = s[key]
      if (typeof v === "number") b[key].push(v)
    }
  }
  const avg = (xs: number[]) =>
    xs.length ? Math.round(xs.reduce((a, b) => a + b, 0) / xs.length) : null
  return {
    history: {
      t: buckets.map((_, k) => start + (k + 1) * BUCKET_MS),
      cpu: buckets.map((b) => avg(b.c)),
      mem: buckets.map((b) => avg(b.m)),
      netIn: buckets.map((b) => avg(b.i)),
      netOut: buckets.map((b) => avg(b.o)),
      temp: buckets.map((b) => avg(b.tc)),
      gpu: buckets.map((b) => avg(b.g)),
      edge: buckets.map((b) => avg(b.e)),
    },
    // An hour of samples before claiming a percentage.
    availability24h: seen >= 12 ? Math.round((up / seen) * 1000) / 10 : null,
  }
}

/** Every node's status, or null when unconfigured, empty, unreachable or malformed. */
export async function readLabStatus(
  env: Env = process.env,
  fetchImpl: Fetch = fetch,
  options: { revalidate?: number; now?: Date } = {},
): Promise<LabStatus | null> {
  const config = storeConfig(env)
  if (!config) return null
  const now = options.now ?? new Date()
  try {
    const stored = await call<StatusPayload>(config, "/status", {
      fetchImpl,
      revalidate: options.revalidate,
    })
    const nodes = stored
      .slice(0, 8)
      .map(({ report, samples }) => ({ ...report, ...summarizeHistory(samples, now) }))
    return nodes.length > 0 ? { nodes } : null
  } catch {
    return null
  }
}
