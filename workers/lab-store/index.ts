/**
 * The lab's store: a Cloudflare Worker in front of one SQLite-backed Durable Object, called only
 * by the site (lib/lab/store.ts) with a shared bearer token.
 *
 *   POST /heartbeat              stores one heartbeat, answers with the transitions it logged
 *   GET  /status                 every node's latest report and 24h of samples
 *   GET  /record?from=…&to=…     current states, recent events, daily rollups (UTC days, inclusive)
 *   POST /import                 merges history from the previous store, once
 *
 * Requests to one object run one at a time and nothing here awaits between reading and writing,
 * so a heartbeat is atomic. Each key is one billed row per write; keep them few.
 */
import {
  dayKey,
  UPTIME_DAYS,
  type EntityReading,
  type EntityState,
  type LabEvent,
} from "../../lib/lab/incidents"
import type { Sample } from "../../lib/lab/store"
import type { LabNode } from "../../lib/lab/types"

// Not exported: a Worker's entry file may only export handlers and classes.
/** One history sample per node per 5 minutes, 24h of them. */
const HISTORY_EVERY_MS = 5 * 60_000
const HISTORY_MAX = 288
/** Newest transitions kept (they're also dropped from view after 30 days). */
const EVENTS_MAX = 500
const DAY_MS = 86_400_000
/** Latest reports are served for a month, so a long outage still reads "down", not "unknown". */
const LATEST_KEEP_MS = 30 * DAY_MS
/** Daily rollups live a day longer than the bars reach back. */
const ROLLUP_KEEP_MS = (UPTIME_DAYS + 1) * DAY_MS

export type StoredReport = LabNode & { receivedAt: string }
/** A day's samples per entity: `<id>:n` taken, `<id>:u` up. */
export type Rollup = Record<string, number>

export interface HeartbeatWrite {
  /** Epoch seconds, from the signed request; a node's reports must be newer than its last. */
  signedAt: number
  /** Epoch ms. */
  now: number
  /** Seconds of silence after which a node that's back gets a gap event. */
  gap: number
  /** `report` is null for a peer seen offline: it only gets a sample and its readings. */
  entries: {
    name: string
    report: StoredReport | null
    sample: Sample
    readings: EntityReading[]
  }[]
}
/** What a stored heartbeat did: nodes written (0 means a replay) and the transitions it logged. */
export interface WriteResult {
  written: number
  events: LabEvent[]
}
export type StatusPayload = { report: StoredReport; samples: Sample[] }[]
export interface RecordPayload {
  states: Record<string, EntityState>
  /** Newest first. */
  events: LabEvent[]
  /** Only days with samples. */
  days: Record<string, Rollup>
}

/** The part of a Durable Object's `ctx.storage` used here. */
export interface Storage {
  kv: {
    get(key: string): unknown
    put(key: string, value: unknown): void
    delete(key: string): boolean
    list(options: { prefix?: string; start?: string; end?: string }): Iterable<[string, unknown]>
  }
  transactionSync<T>(callback: () => T): T
}

export class LabStore {
  private storage: Storage

  constructor(ctx: { storage: Storage }) {
    this.storage = ctx.storage
  }

  async fetch(request: Request): Promise<Response> {
    const { pathname, searchParams } = new URL(request.url)
    const now = Date.now()
    switch (`${request.method} ${pathname}`) {
      case "POST /heartbeat": {
        const body = (await request.json()) as HeartbeatWrite
        return Response.json(this.storage.transactionSync(() => this.write(body)))
      }
      case "GET /status":
        return Response.json(this.status(now))
      case "GET /record":
        return Response.json(
          this.record(searchParams.get("from") ?? "", searchParams.get("to") ?? ""),
        )
      case "POST /import": {
        const body = (await request.json()) as RecordPayload
        const done = this.storage.transactionSync(() => this.import(body, now))
        return done
          ? Response.json({ imported: true })
          : Response.json({ error: "Already imported" }, { status: 409 })
      }
      default:
        return Response.json({ error: "Not found" }, { status: 404 })
    }
  }

  private get<T>(key: string, fallback: T): T {
    return (this.storage.kv.get(key) as T | undefined) ?? fallback
  }

  /**
   * For each entry: skip it if this node already has a heartbeat signed at or after this one
   * (replay); store the latest report; add a history sample when the last is ≥ 5 minutes old.
   * Peers seen offline are recorded too, as the silent node can't report its own downtime (but
   * not from a replay).
   *
   * Then each reading: a state that differs from the stored one is a transition, logged with the
   * seconds spent in the old state; a node back after more than `gap` of silence gets a gap
   * event. With each history sample, readings that have bars add to today's rollup.
   */
  private write({ signedAt, now, gap, entries }: HeartbeatWrite): WriteResult {
    const { kv } = this.storage
    const nowS = Math.floor(now / 1000)
    const states = this.get<Record<string, EntityState>>("state", {})
    const events: LabEvent[] = []
    const dayName = `day:${dayKey(now)}`
    const storedDay = this.get<Rollup | null>(dayName, null)
    const day: Rollup = storedDay ?? {}
    let rolled = false
    let written = 0
    let replayed = false

    for (const { name, report, sample, readings } of entries) {
      if (report) {
        const last = this.get<{ signedAt: number } | null>(`node:${name}`, null)
        if (last && last.signedAt >= signedAt) {
          replayed = true
          continue
        }
        kv.put(`node:${name}`, { signedAt, report })
        written += 1
      } else if (replayed && written === 0) {
        continue
      }

      const samples = this.get<Sample[]>(`hist:${name}`, [])
      const sampled = now - (samples.at(-1)?.t ?? 0) >= HISTORY_EVERY_MS
      if (sampled) kv.put(`hist:${name}`, [...samples, sample].slice(-HISTORY_MAX))

      for (const { id, state, bar } of readings) {
        const current = states[id]
        let since = nowS
        if (current && current.state !== state) {
          const d = Math.max(0, nowS - current.since)
          events.unshift({ t: nowS, id, from: current.state, to: state, d })
        } else if (current) {
          since = current.since
          const silent = nowS - current.seen
          if (report && state === "up" && id.startsWith("node:") && silent > gap) {
            events.unshift({ t: current.seen, id, from: "up", to: "nodata", d: silent })
          }
        }
        states[id] = { state, since, seen: nowS }
        if (sampled && bar !== undefined) {
          day[`${id}:n`] = (day[`${id}:n`] ?? 0) + 1
          day[`${id}:u`] = (day[`${id}:u`] ?? 0) + bar
          rolled = true
        }
      }
    }

    if (written === 0 && replayed) return { written, events: [] }
    kv.put("state", states)
    if (events.length > 0) {
      kv.put("events", [...events, ...this.get<LabEvent[]>("events", [])].slice(0, EVENTS_MAX))
    }
    if (rolled) {
      kv.put(dayName, day)
      if (!storedDay) {
        const expired = kv.list({ prefix: "day:", end: `day:${dayKey(now - ROLLUP_KEEP_MS)}` })
        for (const [key] of [...expired]) kv.delete(key)
      }
    }
    // Oldest first, for the alerts.
    return { written, events: events.reverse() }
  }

  private status(now: number): StatusPayload {
    const nodes = [...this.storage.kv.list({ prefix: "node:" })] as [
      string,
      { report: StoredReport },
    ][]
    return nodes
      .filter(([, { report }]) => now - Date.parse(report.receivedAt) < LATEST_KEEP_MS)
      .map(([key, { report }]) => ({
        report,
        samples: this.get<Sample[]>(`hist:${key.slice("node:".length)}`, []),
      }))
  }

  private record(from: string, to: string): RecordPayload {
    // "~" sorts after every date, so the last day is included.
    const days = this.storage.kv.list({ start: `day:${from}`, end: `day:${to}~` })
    return {
      states: this.get("state", {}),
      events: this.get("events", []),
      days: Object.fromEntries(
        [...days].map(([key, rollup]) => [key.slice("day:".length), rollup as Rollup]),
      ),
    }
  }

  /** Adds the previous store's record to what's been recorded here since. Once: counts add up. */
  private import(old: RecordPayload, now: number): boolean {
    const { kv } = this.storage
    if (kv.get("imported")) return false
    for (const [day, counts] of Object.entries(old.days)) {
      const merged = this.get<Rollup>(`day:${day}`, {})
      for (const [field, n] of Object.entries(counts)) merged[field] = (merged[field] ?? 0) + n
      kv.put(`day:${day}`, merged)
    }
    const events = [...this.get<LabEvent[]>("events", []), ...old.events]
    kv.put("events", events.sort((a, b) => b.t - a.t).slice(0, EVENTS_MAX))
    const states = this.get<Record<string, EntityState>>("state", {})
    for (const [id, state] of Object.entries(old.states)) {
      if (states[id]?.state === state.state) {
        states[id].since = Math.min(states[id].since, state.since)
      }
    }
    kv.put("state", states)
    kv.put("imported", now)
    return true
  }
}

interface WorkerEnv {
  /** Secret; the same value as LAB_STORE_TOKEN on the site. */
  LAB_STORE_TOKEN?: string
  LAB_STORE: { getByName(name: string): { fetch(request: Request): Promise<Response> } }
}

/** Compares digests, so how long it takes says nothing about the token. */
async function authorized(request: Request, token: string | undefined): Promise<boolean> {
  if (!token) return false
  const digest = async (text: string) =>
    new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text))).join()
  const given = request.headers.get("authorization") ?? ""
  return (await digest(given)) === (await digest(`Bearer ${token}`))
}

const worker = {
  async fetch(request: Request, env: WorkerEnv): Promise<Response> {
    if (!(await authorized(request, env.LAB_STORE_TOKEN))) {
      return Response.json({ error: "Unauthorized" }, { status: 401 })
    }
    return env.LAB_STORE.getByName("lab").fetch(request)
  },
}
export default worker
