// @vitest-environment node
/**
 * The site's store functions against the real Worker and Durable Object code
 * (workers/lab-store), with a Map standing in for the object's storage.
 */
import { beforeEach, describe, expect, it } from "vitest"
import type { LabEvent } from "@/lib/lab/incidents"
import { readLabDays, readLabReliability, readLabStatus, writeHeartbeat } from "@/lib/lab/store"
import type { LabNode } from "@/lib/lab/types"
import worker, { LabStore, type RecordPayload, type Storage } from "@/workers/lab-store"

// The Worker's own limits; its entry file can't export them.
const HISTORY_MAX = 288
const EVENTS_MAX = 500
const env = { LAB_STORE_URL: "https://lab-store.example/", LAB_STORE_TOKEN: "t" }

/** Copies values in and out, like the real structured-clone storage. */
function memoryStorage(): Storage {
  const data = new Map<string, unknown>()
  return {
    kv: {
      get: (key) => structuredClone(data.get(key)),
      put: (key, value) => void data.set(key, structuredClone(value)),
      delete: (key) => data.delete(key),
      list: ({ prefix = "", start = "", end }) =>
        [...data]
          .filter(([k]) => k.startsWith(prefix) && k >= start && (end === undefined || k < end))
          .sort(([a], [b]) => (a < b ? -1 : 1)),
    },
    transactionSync: (callback) => callback(),
  }
}

let object: LabStore
const request = (path: string, init?: RequestInit, token: string | undefined = "t") =>
  worker.fetch(new Request(`https://lab-store.example${path}`, init), {
    LAB_STORE_TOKEN: token,
    LAB_STORE: { getByName: () => object },
  })
const fetch = ((url: string, init?: RequestInit) =>
  request(new URL(url).pathname + new URL(url).search, init)) as typeof globalThis.fetch

beforeEach(() => {
  object = new LabStore({ storage: memoryStorage() })
})

const T0 = Date.UTC(2026, 10, 16, 10, 0, 0)
const at = (seconds: number) => new Date(T0 + seconds * 1000)
const signed = (seconds: number) => T0 / 1000 + seconds

function node(name: string, extra: Partial<LabNode> = {}): LabNode {
  return {
    name,
    online: true,
    uptime: 3600,
    interval: 30,
    cpu: { pct: 5, model: null, cores: 4, threads: 4 },
    peers: [],
    ...extra,
  }
}

const tower = (extra: Partial<LabNode> = {}) =>
  node("Tower", {
    services: [{ name: "Jellyfin", up: true }],
    storage: [
      { label: "Bulk storage", usedGiB: 1, totalGiB: 2, health: "ONLINE", kind: "pool" },
      { label: "Off-site backups", usedGiB: 1, totalGiB: 2, health: null, kind: "backup" },
    ],
    backup: { at: 1, status: "ok", covered: 1, total: 1 },
    ...extra,
  })

async function send(n: LabNode, seconds: number) {
  return writeHeartbeat([n], signed(seconds), at(seconds), env, fetch)
}

describe("the lab store", () => {
  it("logs transitions, gaps and ongoing trouble, and rolls up uptime", async () => {
    // First reports: states are recorded, nothing is an event yet.
    expect(await send(tower(), 0)).toEqual({ written: 1, events: [] })
    expect((await send(node("Mini PC #1", { wan: { rttMs: 9, lossPct: 0 } }), 1)).events).toEqual(
      [],
    )
    expect((await send(node("Mini PC #2"), 2)).events).toEqual([])

    // A service goes down, then comes back 2 minutes later.
    const down = await send(tower({ services: [{ name: "Jellyfin", up: false }] }), 30)
    expect(down.events).toEqual([
      { t: signed(30), id: "svc:Jellyfin", from: "up", to: "down", d: 30 },
    ])
    const back = await send(tower(), 150)
    expect(back.events).toEqual([
      { t: signed(150), id: "svc:Jellyfin", from: "down", to: "up", d: 120 },
    ])

    // A replay of an old heartbeat changes nothing.
    expect(await send(tower({ services: [{ name: "Jellyfin", up: false }] }), 30)).toEqual({
      written: 0,
      events: [],
    })

    // Mini PC #2 falls silent; Tower sees it offline; it's back 15 minutes later.
    const offline = { peers: [{ name: "Mini PC #2", online: false }] }
    const seen = await send(tower(offline), 300)
    expect(seen.events).toEqual([
      { t: signed(300), id: "node:Mini PC #2", from: "up", to: "down", d: 298 },
    ])
    // Seen offline again: still the same incident.
    expect((await send(tower(offline), 330)).events).toEqual([])
    for (const s of [450, 600, 750, 900, 1050]) expect((await send(tower(), s)).events).toEqual([])
    expect((await send(tower(), 1200)).events).toEqual([])
    const recovered = await send(node("Mini PC #2"), 1200)
    expect(recovered.events).toEqual([
      { t: signed(1200), id: "node:Mini PC #2", from: "down", to: "up", d: 900 },
    ])

    // Mini PC #1 goes quiet for 20 minutes without anyone noticing: a gap, logged on return.
    const gap = await send(node("Mini PC #1", { wan: { rttMs: 9, lossPct: 0 } }), 1201)
    expect(gap.events).toEqual([
      { t: signed(1), id: "node:Mini PC #1", from: "up", to: "nodata", d: 1200 },
    ])

    // A pool degrades and stays that way: an ongoing incident.
    const degraded = await send(
      tower({
        storage: [
          { label: "Bulk storage", usedGiB: 1, totalGiB: 2, health: "DEGRADED", kind: "pool" },
        ],
      }),
      1350,
    )
    expect(degraded.events.map((e) => [e.id, e.to])).toEqual([
      ["pool:Tower/Bulk storage", "DEGRADED"],
    ])

    const r = await readLabReliability(env, fetch, { now: at(1400) })
    expect(r).not.toBeNull()
    expect(r!.incidents).toEqual([
      {
        kind: "pool",
        node: "Tower",
        name: "Bulk storage",
        state: "DEGRADED",
        start: signed(1350),
        end: null,
      },
      { kind: "node", name: "Mini PC #2", state: "down", start: signed(300), end: signed(1200) },
      { kind: "svc", name: "Jellyfin", state: "down", start: signed(30), end: signed(150) },
      { kind: "node", name: "Mini PC #1", state: "nodata", start: signed(1), end: signed(1201) },
    ])
    expect(r!.days).toHaveLength(90)
    expect(r!.days.at(-1)).toBe("2026-11-16")
    const rows = Object.fromEntries(r!.uptime.map((row) => [row.name, row.days.at(-1)]))
    expect(r!.uptime.map((row) => row.name)).toEqual([
      "Mini PC #1",
      "Mini PC #2",
      "Tower",
      "Internet",
      "Jellyfin",
    ])
    // 5-minute samples: Tower at 0, 300, 600, 900, 1200 (the down at 30 fell between them).
    expect(rows.Jellyfin).toEqual({ up: 5, total: 5 })
    // Mini PC #2: up at 2, down when Tower saw it at 330 (300 was inside its window), up at 1200.
    expect(rows["Mini PC #2"]).toEqual({ up: 2, total: 3 })
    // A percentage from whatever has been recorded, even under a day.
    expect(r!.uptime.find((row) => row.name === "Mini PC #2")!.pct).toBe(66.6)
    expect(r!.uptime.find((row) => row.name === "Jellyfin")!.pct).toBe(100)
  })

  it("reads back the latest report and history, newest signature winning", async () => {
    const real = Date.now()
    const n = tower()
    await writeHeartbeat([n], real / 1000, new Date(real), env, fetch)
    await writeHeartbeat([{ ...n, uptime: 1 }], real / 1000, new Date(real + 1000), env, fetch)
    const status = await readLabStatus(env, fetch, { now: new Date(real) })
    expect(status?.nodes.map((x) => [x.name, x.uptime])).toEqual([["Tower", 3600]])
    expect(status?.nodes[0].history.cpu.at(-1)).toBe(5)
  })

  it("ignores a replay's view of its peers", async () => {
    await send(tower(), 0)
    await send(tower({ peers: [{ name: "Mini PC #2", online: false }] }), 0)
    const record = await readLabDays(["2026-11-16"], env, fetch)
    expect(Object.keys(record!.states)).not.toContain("node:Mini PC #2")
  })

  it("stops serving a node that has been silent for a month", async () => {
    const old = new Date(Date.now() - 31 * 86_400_000)
    await writeHeartbeat([tower()], old.getTime() / 1000, old, env, fetch)
    expect(await readLabStatus(env, fetch)).toBeNull()
  })

  it("keeps a day of samples, the newest events and 91 days of rollups", async () => {
    const storage = memoryStorage()
    object = new LabStore({ storage })
    // Flips on every 5-minute sample, for more samples and events than are kept.
    for (let i = 0; i < EVENTS_MAX + 10; i++) {
      await send(tower({ services: [{ name: "Jellyfin", up: i % 2 === 0 }] }), i * 300)
    }
    expect(storage.kv.get("hist:Tower")).toHaveLength(HISTORY_MAX)
    const events = storage.kv.get("events") as LabEvent[]
    const flips = events.filter((e) => e.id === "svc:Jellyfin")
    expect(events).toHaveLength(EVENTS_MAX)
    expect(flips[0].t).toBe(signed((EVENTS_MAX + 9) * 300))

    const days = () => [...storage.kv.list({ prefix: "day:" })].map(([key]) => key)
    expect(days()).toEqual(["day:2026-11-16", "day:2026-11-17", "day:2026-11-18"])
    await send(tower(), 92 * 86_400) // 2027-02-16: 91 days back is 2026-11-17
    expect(days()).toEqual(["day:2026-11-17", "day:2026-11-18", "day:2027-02-16"])
  })

  it("refuses a wrong token, and everything while it has none", async () => {
    const authorization = "Bearer t"
    expect((await request("/status")).status).toBe(401)
    expect((await request("/status", { headers: { authorization: "Bearer x" } })).status).toBe(401)
    expect((await request("/status", { headers: { authorization } })).status).toBe(200)
    expect((await request("/status", { headers: { authorization } }, "")).status).toBe(401)
    expect((await request("/nope", { headers: { authorization } })).status).toBe(404)
  })

  it("merges the previous store's record once", async () => {
    await send(tower(), 0)
    const old: RecordPayload = {
      states: {
        "node:Tower": { state: "up", since: 100, seen: 200 },
        "svc:Jellyfin": { state: "down", since: 100, seen: 200 },
      },
      events: [{ t: 150, id: "svc:Jellyfin", from: "up", to: "down", d: 50 }],
      days: {
        "2026-11-15": { "node:Tower:n": 288, "node:Tower:u": 280 },
        "2026-11-16": { "node:Tower:n": 10, "node:Tower:u": 9 },
      },
    }
    const post = () =>
      request("/import", {
        method: "POST",
        headers: { authorization: "Bearer t" },
        body: JSON.stringify(old),
      })
    expect((await post()).status).toBe(200)
    expect((await post()).status).toBe(409)

    const record = await readLabDays(["2026-11-14", "2026-11-15", "2026-11-16"], env, fetch)
    expect(record!.rollups[0]).toEqual({})
    expect(record!.rollups[1]).toEqual({ "node:Tower:n": 288, "node:Tower:u": 280 })
    expect(record!.rollups[2]).toMatchObject({ "node:Tower:n": 11, "node:Tower:u": 10 })
    expect(record!.events).toEqual(old.events)
    // Up all along, so since the older date; Jellyfin has changed, so its own.
    expect(record!.states["node:Tower"].since).toBe(100)
    expect(record!.states["svc:Jellyfin"]).toMatchObject({ state: "up", since: signed(0) })
  })
})
