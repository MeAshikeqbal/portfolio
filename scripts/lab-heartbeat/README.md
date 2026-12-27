# Homecave heartbeat

Feeds [itsashik.dev/homecave](https://www.itsashik.dev/homecave) without exposing anything on the
lab: each Proxmox node **calls out** every 30 seconds with a signed, anonymized report of itself.
The site stores the latest report and 24h of 5-minute samples per node in a Cloudflare
Durable Object ([`workers/lab-store`](../../workers/lab-store/index.ts)).

- **Up** (green) only for a node's own report that's under ~90 seconds old.
- **Down** (red) when a node is silent and a fresh peer sees it offline.
- **No data** (grey) otherwise.

`heartbeat.py` is standard-library Python (python3 ships with Proxmox VE). It reads only its own
node through the local API with a **read-only PVEAuditor token**, verifying TLS against the
cluster CA.

## What leaves the lab
Public names and rounded numbers, nothing else:

| Area | What's sent |
|---|---|
| Node | public name, uptime (to the hour), CPU % and short model ("Ryzen 5 3600") with cores and threads, load 1/5/15, memory and swap %, network in/out KB/s |
| Guests | running/total **per category** (`media, network, storage, security, home, apps, other`), never names or ids |
| Storage | per **label** (never pool names): used/total GiB, ZFS health. Shared stores (off-site backups) come from one node only |
| Peers | the other nodes' online flags, by public name |
| Resources | CPU % (of the node) and memory GiB used by running guests, **per category** |
| Collector (optional) | see below |

**Never sent:** hostnames, IPs, guest names, vmids or tags, pool names or layout, kernel or PVE versions, CPU flags, or serials.

Check this yourself at any time without sending anything:

```sh
set -a; . /etc/lab-heartbeat.env; DRY_RUN=1 /usr/local/bin/lab-heartbeat
```

## The collector (inside the guests)
The read-only token can't see inside containers, so `collect.py` runs as **root** on a 60s timer
and never sends anything itself. It runs a fixed set of read-only checks and writes an
already-anonymized `/run/lab-collect/collect.json`, which the sender merges into its next report
when it's under 3 minutes old:

| Section | What's sent | How it's measured |
|---|---|---|
| Services | `{name, up}` for the public names in its config only | `systemctl is-active`, `docker ps`, `pidof` inside the guest (`lxc-attach` / `qm guest exec`); a stopped guest is down, a failed check is left out |
| Containers | healthy/total across the configured guests | `docker ps`; finished one-shot jobs (`Exited (0)`) aren't counted; private containers only add to the counts |
| Temperatures | CPU package °C, hottest disk °C | hwmon (`k10temp`/`coretemp`), `smartctl -n standby` (never wakes a disk) |
| GPU | utilisation %, VRAM, encoder sessions, °C | `nvidia-smi` |
| Scrubs | per public pool label: last scrub date, errors | `zpool status` |
| Backups | last nightly round: when, worst status, guests covered/total | `pvesh` tasks and backup jobs |
| WAN | latency to the fastest public resolver, % loss | 5 pings each |
| Edge | requests/min, % 5xx over 2h | counts new lines in the reverse proxy's access log |
| DNS | queries and % blocked over up to 24h | counts new lines in AdGuard's query log |
| Media | GB saved by re-encoding | Tdarr's local statistics API |
| Security | requests checked over 24h (hourly; backfilled once from the proxy's access log), blocklist size by kind, IPs banned by its own detections, attacks over 24h (hourly) by broad kind (probing, exploit, brute force, crawler, other) | CrowdSec's `cscli` inside the edge VM; IPs, countries, ASNs and scenario names never leave the collector, and the site never names the tool |

Log counting is incremental (by byte offset, in `/var/lib/lab-collect/state.json`), so lines,
paths, client IPs and domains are never read twice and never leave the collector. Slow probes
are refreshed less often (backups and scrubs every 15 min, disk temperature, WAN and Tdarr
every 5).

Config `/etc/lab-collect.json` (root, 600), per node; every section is optional:
```json
{"services": [{"name": "Jellyfin", "ct": 104, "systemd": "jellyfin"},
              {"name": "Traefik", "vm": 150, "docker": ["traefik"]},
              {"name": "AdGuard Home", "ct": 100, "process": "AdGuardHome"},
              {"name": "Proxmox Backup Server", "storage": "pbs-sea"}],
 "docker": ["ct:106", "vm:150"],
 "edge": {"vm": 150, "log": "/opt/traefik/logs/access.log"},
 "dns": {"ct": 100, "log": "/opt/AdGuardHome/data/querylog.json"},
 "tdarr": {"ct": 107, "url": "http://localhost:8265"},
 "security": {"vm": 150, "container": "crowdsec", "log": "/opt/traefik/logs/access.log"},
 "wan": ["1.1.1.1", "8.8.8.8"], "gpu": true, "backup": true}
```
Service names must match the Homecave rows in the Studio (that's where the badges go).
Install: `install -m 755 collect.py /usr/local/bin/lab-collect`, copy `lab-collect.service` and
`.timer`, `systemctl enable --now lab-collect.timer`. Check it with
`set -a; . /etc/lab-heartbeat.env; DRY_RUN=1 /usr/local/bin/lab-collect` (prints, sends nothing).
Tests: `python3 -I test_collect.py`.

## Install (on every node)

1. **Token** (once, on any node; tokens are cluster-wide):
   ```sh
   pveum user add heartbeat@pve --comment "itsashik.dev heartbeat (read-only)"
   pveum acl modify / --users heartbeat@pve --roles PVEAuditor
   pveum user token add heartbeat@pve site --privsep 0   # prints the secret once
   ```
2. **Shared secret:** `openssl rand -hex 32`. Put it in Vercel as `LAB_HEARTBEAT_SECRET`.
   The site also needs the [store](#store).
3. **Config** `/etc/lab-heartbeat.env` (mode 600, root). It's the same on every node, except that
   `REPORT_SHARED=1` goes on exactly one node:
   ```sh
   PVE_TOKEN_ID=heartbeat@pve!site
   PVE_TOKEN_SECRET=<from step 1>
   LAB_HEARTBEAT_SECRET=<from step 2>
   LAB_HEARTBEAT_URL=https://www.itsashik.dev/api/lab-heartbeat
   NODE_NAMES="pve=Tower,pve-1=Mini PC #1,pve-2=Mini PC #2"
   STORAGE_LABELS="big-tank=Bulk storage,local-zfs=VM disks,pbs-sea=Off-site backups"
   ZFS_LABELS="big-tank=Bulk storage,rpool=VM disks"
   GUEST_CATEGORIES="104=media,107=media,103=media,150=network,101=network,..."
   REPORT_SHARED=1
   ```
   Public node names must match the Homecave "Homelab" rows in the Studio, so each node panel
   gets its spec line. Unmapped storage is skipped, unmapped guests count as `other`, and a
   node missing from `NODE_NAMES` refuses to send.
4. **Install and start:**
   ```sh
   install -m 755 heartbeat.py /usr/local/bin/lab-heartbeat
   install -m 644 lab-heartbeat.service lab-heartbeat.timer /etc/systemd/system/
   systemctl daemon-reload && systemctl enable --now lab-heartbeat.timer
   systemctl start lab-heartbeat.service && journalctl -u lab-heartbeat -n 5
   ```
   A healthy run logs nothing (HTTP 204).
   - `401`: a secret mismatch, or a clock more than 5 minutes off.
   - `501`: the site's env vars aren't set.
   - `409`: ignored (a report for that node already arrived).

## Incidents, uptime bars and alerts
The same `EVAL` that stores a heartbeat also keeps the lab's track record, so it costs no extra
commands:
- **State per entity:** each machine, named service, ZFS pool, the internet line and the nightly
  backup round. A change of state (`up` to `down`, `ONLINE` to `DEGRADED`, `ok` to `failed`) is
  logged in `lab:events` with the time spent in the old state (newest 500 kept, shown for 30
  days). A machine heard from again after more than 3 minutes of silence logs a gap ("no data
  from Tower, 12 min"), unless a peer had already reported it down.
- **Daily rollups** `lab:day:<UTC date>`: with each 5-minute history sample, `<entity>:n` (samples)
  and `<entity>:u` (up) for machines, services and the internet. Kept 91 days; Homecave draws
  them as 90-day bars and claims a percentage only after a day of samples.

Homecave reads all of it in one more `EVAL`, cached for a minute.

**Phone alerts (private, optional):** set `NTFY_TOPIC` in Vercel (a long random topic on ntfy.sh,
or your own server with `NTFY_URL` and `NTFY_TOKEN`) and every logged change is pushed after the
heartbeat is answered: high priority when something breaks, normal when it recovers.

**Dead-man switch (optional):** a total outage (power, internet or the site itself) sends
nothing, so nothing gets logged. For that, create one healthchecks.io check per node (period
1 minute, grace 5 minutes, alerting to the same ntfy topic) and add its ping URL to that node's
`/etc/lab-heartbeat.env`:
```sh
HC_PING_URL=https://hc-ping.com/<uuid>
```
The agent pings it after every heartbeat the site accepts, so the check goes quiet, and alerts,
whenever heartbeats stop getting through, whatever the reason.

## Store
The site keeps reports in a Cloudflare Worker with one SQLite-backed Durable Object, on the free
plan. Only the site calls it, with a bearer token. Deploy it (again after changing
`workers/lab-store` or what it imports; Vercel doesn't):

```sh
cd workers/lab-store
npx wrangler@4.177.0 deploy                       # prints the Worker's URL
npx wrangler@4.177.0 secret put LAB_STORE_TOKEN   # openssl rand -hex 32
```

Put the URL and the same token in Vercel as `LAB_STORE_URL` and `LAB_STORE_TOKEN`. Until the
token is set, the Worker refuses everything.

## Budget
Three nodes every 30s is 8,640 heartbeats a day, about 260k Vercel function invocations a month.
Each is one request to the store and writes two rows (the report, the current states), plus two
more every 5 minutes (history, the day's rollup) and one per logged transition: about 19k rows a
day. Reads of `/api/lab-status` are one request, CDN-cached for 30s; Homecave's track record is
one, cached for 60s.

Cloudflare's free plan allows 100k requests and 100k rows written a day, resetting at 00:00 UTC.
Past a limit the store fails until then, heartbeats get a 502, and the Vercel log says why.
