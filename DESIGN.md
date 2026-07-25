# Unport — design notes

Run Docker Compose projects without publishing host ports. Every service that
used to be `localhost:3000` becomes `web.myproject.test` — no port collisions
between projects, no remembering which project owns 5432, no editing
`docker-compose.yml` to dodge a conflict.

Status: pre-implementation. This document is the argument for a command surface
and the catalogue of things that will break.

---

## 1. Mental model

```
                      ┌──────────────────────────────────────┐
  browser             │  docker network: unport (shared)     │
  api.shop.test  ──┐  │                                      │
                   │  │   ┌────────┐    web.shop.test        │
  DNS: *.test      └──┼──▶│  edge  │───▶ shop_web_1          │
  → 127.0.0.1         │   │ :80    │                         │
                      │   │ :443   │───▶ shop_api_1          │
  host :80/:443 ──────┼──▶└────────┘                         │
                      │        │       ┌── project: blog ──┐ │
                      │        └──────▶│ blog_web_1        │ │
                      │                └───────────────────┘ │
                      └──────────────────────────────────────┘
```

Three moving parts:

1. **DNS** — a wildcard resolver so `*.test` hits loopback on the host.
2. **Edge** — one long-lived reverse proxy container, attached to a shared
   `unport` network, holding the only published ports on the machine (80/443).
3. **Compose override** — a generated file that strips `ports:`, attaches the
   `unport` network and adds routing labels. `unport link` writes it and wires
   `COMPOSE_FILE`; your own `docker compose up` picks it up. Unport does not run
   your project — see §2, "Non-goal".

### Why the edge must be a container

On macOS (Docker Desktop, Colima, OrbStack-with-Docker) the host has **no route
to container IPs** — containers live inside a VM behind a NAT. A host-side proxy
process physically cannot reach `172.18.0.4:3000`. So the proxy runs *inside*
Docker, on the shared network, and is the one thing that publishes ports.

Corollary: unport is not "zero ports on the machine". It's "**two** ports on the
machine, shared by every project". That's the honest pitch and it should be in
the README.

### Naming

| Case | Hostname |
|---|---|
| single HTTP port | `<service>.<project>.test` |
| compose `ports[].name: admin` | `admin.<service>.<project>.test` |
| several unnamed ports | `<service>-<port>.<project>.test` |
| explicit override | whatever `x-unport.host` says |

Project name comes from `docker compose config --format json | .name` — **never
reimplement compose's normalization rules**, ask compose. Same for service
names, except `_` → `-` (underscores are legal in compose, illegal in
hostnames), which introduces a collision class: `my_api` and `my-api` in the
same project both want `my-api.proj.test`. Detect and hard-error.

### The hostname label is not the compose project name

Directory-derived names are often long and ugly, and §9.4 called that out as a
real ergonomic cost — `api.canals-takehome-eda.test` is worse to type than
`localhost:8000`. So the label is overridable:

| Source | Scope | Wins over |
|---|---|---|
| `--name canals` | this invocation | everything |
| `UNPORT_NAME` in `.env` | machine-local, persisted by `link --name` | below |
| `x-unport.name` (top level) | checked in, shared with the team | below |
| compose project name | fallback | — |

**These are two different names and conflating them destroys data.** Compose's
project name prefixes containers, networks and volumes. Renaming it turns
`canals-takehome-eda_pgdata` into `canals_pgdata`, compose stops finding the
old volume, and the developer's database appears to have vanished. The label
therefore affects hostnames *only*; `-p` / `COMPOSE_PROJECT_NAME` remain
compose's business and unport never touches them. There is a regression test
asserting `plan.project` survives a `--name` override.

Labels are normalized to a valid DNS label, and `link` reports it when the
input had to change (`"My Cool App!"` → `mycoolapp`).

TLD default `.test` (RFC 6761 reserved, no public registry, no HSTS preload).
Not `.dev` — it is HSTS-preloaded, so plain HTTP is impossible and any TLS
misconfiguration is unrecoverable in Chrome. Not `.local` — that's mDNS.
`.localhost` is tempting because Chrome/Firefox/systemd-resolved resolve
`*.localhost` to loopback with zero setup, but the macOS system resolver does
not, so `curl` and every non-browser client break. Worth supporting as a
`--tld localhost` mode for the "I refuse to touch /etc/resolver" crowd, with
the caveat documented.

---

## 2. Command surface

### Machine setup

| Command | Does |
|---|---|
| `unport init` | Idempotent bootstrap: create `unport` network, generate + trust local CA, install DNS resolver, start edge. Prints exactly what it changed and how to undo it. |
| `unport uninstall` | Reverses `init`. Removes resolver file, untrusts CA, stops edge, removes network. Leaves project containers alone. |
| `unport doctor` | The most important command. See §4. |
| `unport ca install \| path \| trust <target>` | CA lifecycle. `trust node\|python\|java\|firefox\|container` for stores the system keychain doesn't cover. |
| `unport dns install \| uninstall \| test` | Resolver lifecycle, split out because it's the #1 thing corporate VPNs eat. |
| `unport edge start \| stop \| restart \| logs \| status` | Edge lifecycle. Every other command auto-starts it. |

### Daily driver

| Command | Does |
|---|---|
| `unport ls` | **Cross-project.** Every routed service on the machine, project, health, URL. This is the "what is running and where" command. |
| `unport url <svc>` | Prints one URL. Scriptable: `curl $(unport url api)/health`. |
| `unport open [svc]` | Opens browser. No arg → the project’s only web service; refuses to guess between two. |
| `unport env <svc>` | Emits connection env for the host: `DATABASE_URL=…`, `REDIS_URL=…`. `--format shell\|dotenv\|json`. |

Note what is *not* in that table: `up`, `down`, `ps`, `logs`, `exec`, `restart`.

### Non-goal: replacing the compose CLI

An earlier draft of this document promised "thin passthrough so unport can
fully replace `docker compose` in muscle memory", and `up` and `down` were
built against it. Both were deleted. The reasoning:

- **The wrapper set has no natural edge.** `up` and `down` immediately imply
  `logs`, `ps`, `exec`, `restart`, `build`, `pull`. Every one is a surface that
  can silently diverge from the real thing, and the line between "these two"
  and "the rest" is arbitrary.
- **Every wrapper is a second place to be wrong.** Building `down` surfaced
  this concretely: it has to compute the same `-f` list and the same `-p` as
  `up`, or it tears down something else — and compose exits 0 either way. That
  is a bug class unport created for itself and then had to defend against.
- **The override already wins.** `link` writes a file and wires `COMPOSE_FILE`;
  after that the developer's existing `docker compose up` works unchanged, and
  so do their Makefile, their CI, their IDE and the teammate who has never
  installed unport. A wrapper is strictly worse than that on every axis except
  keystrokes.

So unport writes files and answers questions. It does not run your project.

What `up` did that `link` alone cannot is notice that the compose file changed
after the override was generated. That is a real gap and it belongs in the
read-only commands, not in a wrapper — see §4.11.

### Escape hatches — the ones that make it adoptable

| Command | Does |
|---|---|
| `unport plan` | **Dry run.** Reads the compose project and prints what unport would do to each service: hostname, stripped ports, TCP allocations, and *warnings for every unsupported construct*. Zero side effects. First command anyone should run on an existing repo. |
| `unport expose <svc> [--port N]` | Temporarily publish a real host port for one service. For debuggers, native profilers, whatever doesn't speak HTTP. |
| `unport connect <svc>` | Ad-hoc TCP forward for databases. Prints a `127.0.0.1:PORT`, holds it open until Ctrl-C. No permanent port allocation. |
| `unport eject` | Writes the generated compose override into the repo as a real file and prints the plain `docker compose` command. Unport should never be a one-way door. |
| `unport share <svc>` | (Later.) Public tunnel URL. |

### Config

`unport config get|set|edit` over `~/.unport/config.yaml`: TLD, edge ports,
bind address, TCP port range, default HTTPS-only, per-project overrides.

Per-service config lives in the compose file itself under `x-unport`, which
compose ignores and unport reads:

```yaml
services:
  api:
    x-unport:
      host: api.shop.test        # explicit hostname
      port: 8080                 # which container port is "the" web port
      protocol: http | https | h2c | tcp | udp | skip
      tcp_port: 25432            # pin a host port for TCP services
      headers: { X-Foo: bar }
```

---

## 3. How the compose transform works

Two viable strategies:

**A. Generate a resolved file** — `docker compose config --format json`,
transform the graph, write to `~/.unport/projects/<hash>/compose.yaml`, run
`docker compose -f <generated> --project-directory <orig> -p <name> up`.
Handles `extends`, `include`, `.env` interpolation, and multi-`-f` merges for
free, because compose already did all of it. Version-independent.

**B. Append an override file** with `ports: !reset null` plus network and
labels. Keeps the user's file as source of truth, but `!reset` needs
Compose ≥ 2.24, and merge semantics for `ports` across several `-f` files are
subtle enough to be a bug farm.

**Recommend A**, regenerated on every invocation (it's ~100ms), with B as a
documented fallback. A also gives one place to reason about the final graph,
which every warning in §4 depends on.

The transform per service:

1. Read the port set: union of `ports[].target`, `expose`, and the image's
   `Config.ExposedPorts` from `docker image inspect`.
2. Decide HTTP vs TCP vs skip.
3. Delete `ports` (unless `network_mode: host`).
4. Attach `networks: [unport]`.
5. Add routing labels for the edge.
6. Give the **edge** a network alias for every hostname it serves, so a
   container calling `https://api.shop.test` resolves to the edge instead of
   NXDOMAIN. Hostname parity inside and outside the network is not optional —
   without it, OAuth redirect URIs and any service-to-service call through a
   public URL breaks in a way that's miserable to debug.

### Which services get routed by default

**Only services that had `ports:` published**, plus anything with `x-unport`.
A service with only `expose:` — the classic unpublished Postgres — stays
internal. Unport's job is to relocate ports the user already chose to open, not
to open new ones. `--all` overrides.

---

## 4. Edge cases

### 4.1 Port declarations

- **Short-syntax zoo**: `"3000"`, `"3000:3000"`, `"127.0.0.1:8001:8001"`,
  `"8000-9000:80"`, `"3000-3005:3000-3005"`, `"6060:6060/udp"`,
  `"127.0.0.1::5000"`, `"[::1]:8080:80"`. Don't parse these — take `docker
  compose config` output, which normalizes everything to long syntax.
- **The `${VAR:-default}` trap makes hand-parsing actively unsafe.** Hoppscotch
  ships `"3080:${HOPP_ALTERNATE_PORT:-80}"` and Jitsi
  `"${JVB_PORT:-10000}:${JVB_PORT:-10000}/udp"`. The `:-` default-value syntax
  puts *a colon and a hyphen inside the port spec*, so a naive parser reads two
  colons as `host_ip:host:container` and the hyphen as a range. Both wrong.
  23% of surveyed projects interpolate ports (§8). This is the single
  strongest argument for §3 strategy A.
- **Explicit `127.0.0.1:` binding is an intent signal, not noise.** 30% of
  surveyed projects use it — LocalStack, Jitsi's colibri/jicofo admin ports,
  Authentik, Langfuse. The author already decided this port is loopback-only
  and non-public, which makes it *more* appropriate to relocate, not less.
  Treat a `0.0.0.0` bind as the one needing a second look.
- **Port ranges** — `"3000-3005:3000-3005"` is one service claiming six ports.
  Route the first, warn about the rest, or `-3001.svc.proj.test` each. Ranges
  usually mean "I don't actually know which one I need", so warn loudly.
- **Classify by probe, not by port registry.** A number→protocol table loses:
  47% of surveyed projects (§8) declare at least one port it can't identify —
  8448 (Matrix federation), 7233 (Temporal gRPC), 26257 (CockroachDB), 1433,
  1521, 5044, 9021. The registry is a prior, not an answer. `up` should open a
  connection to each candidate port and classify from what actually replies;
  `plan`, which runs statically, marks unknowns as *will probe at up* rather
  than guessing. Fall back to `x-unport.port` only when the probe is ambiguous.
- **HTTP/HTTPS pairs on one service collapse to one hostname.** `8000+8443`
  (Kong, Jitsi), `9000+9443` (Authentik), `80+443` (Traefik, mailu) are the
  same application twice. The edge terminates TLS itself, so route the
  plaintext port and drop the TLS twin — emitting two URLs for one service is
  a bug, not thoroughness.
- **UDP** — cannot be HTTP-reverse-proxied. QUIC/HTTP3, DNS, syslog,
  WireGuard, game servers. Leave the published port alone and warn, or drop it
  behind an explicit `--drop-udp`. Never silently break it.
- **Mixed-protocol services** — RabbitMQ (AMQP 5672 + management HTTP 15672),
  MinIO (S3 9000 + console 9001), Elasticsearch (HTTP 9200 + transport 9300).
  Each port needs its own protocol decision. A per-service `protocol:` field is
  insufficient; it has to be per-port.
- **Debug ports** — `9229` (node inspect), `5005` (JDWP), `5678` (debugpy).
  These are TCP and tool-attached, not browsable. Auto-classify as TCP with a
  stable host port, or they'll silently stop working and nobody will know why.

### 4.2 Networking

- **`network_mode: host`** — no docker networking, can't attach. Leave entirely
  alone, warn. (Also a no-op on macOS in most setups, which is its own
  confusion.)
- **`network_mode: "service:x"` / `"container:x"`** — shares another
  container's netns; adding networks is illegal. Route to the *owner*
  container and name the route after the sharing service.
- **`network_mode: none`** — skip.
- **`internal: true` networks** — the user deliberately air-gapped this. Adding
  `unport` punches a hole in it. Require explicit opt-in, never automatic.
- **Static `ipv4_address` / custom subnets** — the `unport` network's subnet
  must not collide. Let Docker pick, but let users pin it in config for the
  one person whose corporate VPN owns 172.18/16.
- **Pre-existing network named `unport`** — adopt if labelled ours, error if
  not.
- **Remote `DOCKER_HOST`** (ssh://, TCP) — the `*.test → 127.0.0.1` trick is
  wrong; the edge's ports are on the remote host. Detect and refuse, or
  document an SSH-forward mode.
- **Rootless Docker / Podman** — can't bind 80/443. Fall back to 8080/8443
  (and then URLs have ports again, which defeats the point) or document
  `net.ipv4.ip_unprivileged_port_start`.
- **Something already on :80/:443** — macOS Apache, another Traefik,
  nginx-proxy, Colima/OrbStack's own proxy. Detect during `init` with a
  specific "this process, this PID" message, not "port in use".

### 4.3 The compose file itself

- **Multiple `-f` files, `extends`, `include`, `${VAR}` interpolation,
  `--env-file`, `--profile`** — all handled by delegating resolution to
  `docker compose config`. This is the single biggest reason not to write our
  own YAML merger.
- **`profiles`** — declared ≠ running. The routing table must be built from
  what actually started, and stale routes for profile-gated services must not
  linger.
- **`deploy.replicas` / `--scale N`** — several containers per service. The
  edge load-balances; the URL stays singular. But `unport connect` for a scaled
  TCP service is ambiguous — pick one and say which.
- **`container_name`** — pins the name, forbids scaling, and may collide across
  projects. Surface it in `plan`.
- **`depends_on` + `healthcheck`** — route only healthy containers where
  possible, so a slow-booting API returns a "starting" page instead of a raw
  502.
- **Long names** — DNS labels cap at 63 chars, FQDN at 253. Truncate with a
  hash suffix, deterministically.
- **`docker compose watch` / `develop`** — must survive the transform.

### 4.4 Applications that notice they moved

This is where users actually give up, and it deserves first-class tooling
rather than a FAQ entry.

- **Host-header allowlists** — Django `ALLOWED_HOSTS`, Rails `config.hosts`,
  Vite `server.allowedHosts`, webpack-dev-server `allowedHosts`,
  Next.js `allowedDevOrigins`. Symptom: a blank page or a 400 that says
  "Invalid Host header". `doctor` should detect the framework from the image or
  the mounted source and print the exact one-line fix.
- **Self-advertising services** — Kafka `KAFKA_ADVERTISED_LISTENERS`, Grafana
  `root_url`, Keycloak `hostname`, MinIO console redirect, Jupyter token URLs,
  Vite HMR websocket URL. These broadcast an address to the client; if it
  doesn't match how the client connected, you get a working page whose
  websocket dies. Ship a recipes table keyed by image name.
  **This class is not merely a recipe — it constrains the architecture.** The
  advertised address lives in the protocol payload, so no proxy can rewrite it
  at runtime; it has to be correct in the container's environment at boot.
  See the ordering constraint in §4.5.
- **Reverse-proxy header trust** — uvicorn/gunicorn trust `X-Forwarded-*` only
  from `127.0.0.1` by default, but the edge is a container at `172.x`. Result:
  `request.url.scheme` stays `http` on an HTTPS request, and absolute redirects
  come back as `http://`. Edge defaults must document `FORWARDED_ALLOW_IPS=*`
  (and the equivalent for Rails, Django `SECURE_PROXY_SSL_HEADER`, Express
  `trust proxy`).
- **OAuth/OIDC redirect URIs** — hardcoded to `localhost:3000` in the provider
  dashboard. Nothing unport can do, but `plan` should warn when it sees
  auth-ish env vars.
- **Cookies** — `Domain=localhost` cookies won't be sent to `*.test`.
  `Secure` cookies now work (we have TLS), which fixes more than it breaks.
- **Websockets, SSE, gRPC/h2c, large uploads, long-running requests** — all
  need explicit proxy config: upgrade passthrough, buffering off, generous
  timeouts, no body-size cap. Get these right in the edge defaults; every one
  of them is a support ticket otherwise.
- **Backends that speak HTTPS with a self-signed cert** — proxy must skip
  verification upstream.

### 4.5 TCP services — the honest limitation

Postgres, MySQL, Redis, Mongo, Kafka can't be routed by hostname. There's no
Host header, and SNI-based routing needs TLS-from-byte-one, which Postgres only
got in v17 (`sslnegotiation=direct`) and Redis/MySQL never.

Container-to-container is unaffected — compose DNS already gives you
`postgres:5432`. The problem is only host tools: `psql`, TablePlus, DataGrip.

Three answers:

1. **Primary — keep the port the project already asked for.** If the compose
   file publishes `5433:5432` and 5433 is free on this machine, unport keeps
   5433. Only when it genuinely collides does it fall back to
   `hash(project, service, port)` in the 20000–29999 range, persisted in
   `~/.unport/ports.json`. The developer chose `5433` and it's in their README,
   their `.env`, and their saved TablePlus connection; replacing it with an
   opaque `27507` is a DX regression dressed up as a feature (§9.1). Unport
   should intervene only where there is an actual conflict — that is the whole
   premise of the tool.
2. `unport connect postgres` — ad-hoc forward, port printed, dies on Ctrl-C.
   A convenience layer over (1), not a replacement for it. **Built.** Because the
   target is already on loopback (per (1)), this needs no sidecar container — it
   is a host-side socket relay, `net` piping two sockets. Its whole reason to
   exist is the collision case: when (1) had to move `5433` to an opaque
   `27507`, `connect` defaults its local port to the *original* `5433`, so the
   `.env` and the saved GUI connection work unchanged. If that port is itself
   busy (usually *because* the collision that displaced this service is still
   holding it), it says so and takes `--port`. When the port was never moved it
   reports the service is already reachable rather than forwarding a port onto
   itself.
3. Unix sockets in `~/.unport/sockets/<project>/<service>.sock` for clients
   that support them.

**Ordering constraint: allocation must happen at transform time, before the
container starts.** Self-advertising services (§4.4) need the final host port
injected into their environment at boot — Kafka's `KAFKA_ADVERTISED_LISTENERS`
is the canonical case. An ad-hoc-only scheme that picks a port at connect time
cannot serve them, which is why (1) is primary and (2) is sugar.

**`unport env` is ambiguous when two services expose the same container port
for the same protocol.** A Postgres + PgBouncer pair both listen on 5432 and
both are valid `DATABASE_URL` targets — apps route through the pooler, host
tooling and migration tests often want the database directly. Unport must not
guess: emit both under distinct names (`DATABASE_URL_DB`, `DATABASE_URL_PGBOUNCER`)
or require `x-unport` to nominate the primary. Silently picking one produces a
config that works until it very confusingly doesn't.

`unport env postgres` then emits the right `DATABASE_URL`, so `.env.local`
stays generated rather than hand-maintained.

### 4.6 TLS and trust

- System keychain install needs sudo/Touch ID — once, at `init`, loudly.
- **Firefox has its own NSS store.** So does Java (`cacerts`), Node
  (`NODE_EXTRA_CA_CERTS`), Python (`certifi`/`REQUESTS_CA_BUNDLE`). `unport ca
  trust <target>` for each.
- **Containers calling each other over public hostnames** need the CA too —
  mount it and set the right env per language.
- Wildcard `*.test` cert vs per-host: per-host is safer and lets the edge mint
  on demand, but means a growing store. Wildcard is one cert but a
  wildcard-for-a-whole-TLD private key on disk at 0600.
- Wildcards are single-label: `*.test` does **not** cover `api.shop.test`.
  Needs `*.<project>.test` per project, or per-host certs. Easy to get wrong.

### 4.7 DNS, in practice

- macOS: `/etc/resolver/test` (needs sudo). Note it applies to the *system*
  resolver, and some tools bypass it.
- Linux: systemd-resolved vs NetworkManager vs plain `/etc/resolv.conf` vs
  dnsmasq — four different install paths. Detect, don't guess.
- WSL2: host Windows resolver plus the WSL side, both.
- `/etc/hosts` has no wildcards — a per-hostname-entry fallback means sudo on
  every `up`. Offer it, don't default to it.
- **Corporate VPNs hijack all DNS.** Cisco AnyConnect, Zscaler, GlobalProtect.
  This is the single most common "unport is broken" report on work laptops.
  `doctor` must test resolution explicitly and name the VPN process if found.
- Browsers cache DNS and HSTS independently of the OS. `doctor` should say
  "also try `chrome://net-internals/#dns`".
- **IPv4 loopback only — never advertise AAAA.** The edge publishes
  `127.0.0.1:443`, not `[::1]:443`, so the resolver must answer `A → 127.0.0.1`
  and return AAAA as NODATA (NOERROR, no records), *not* `AAAA → ::1`. This
  bit hard in real testing: browsers and the default `curl` prefer IPv6, so
  synthesizing `::1` sent every browser to a port the edge does not listen on.
  With another `.test`/`.localhost` proxy installed the symptom is worse than a
  refused connection — portless runs a **root daemon on `::1:443`**, and its
  catch-all 404 answered instead, so unport looked broken (someone else's 404,
  someone else's CA) while its own IPv4 routing was returning 200 the whole
  time. Answering NODATA makes the client fall back to the A record, and as a
  bonus lets unport (IPv4 `.test`) and portless (IPv6) coexist. If dual-stack
  is ever wanted, the fix is to *also bind* `[::1]` on the edge, not to
  advertise an address nothing serves.

### 4.8 Lifecycle

- Container IP changes on restart → the edge must watch the Docker event
  stream, not poll a snapshot.
- Machine sleep / Docker daemon restart → routes go stale. Edge needs
  `restart: unless-stopped` and a reconcile on start.
- Edge dies → *everything* on the machine breaks at once. Every command
  should cheaply verify the edge is alive and offer to restart it.
- `docker kill` / `docker rm -f` outside unport → orphan routes. Reconcile
  from Docker state, treat unport's own state as a cache.
- Hostname collisions from explicit `x-unport.host` across two projects →
  deterministic winner, loud error for the loser.
- Two unport versions / two users on one machine → label the edge with a
  version and refuse to co-exist silently.
- **One-shot services that exit 0 on purpose** — migration/seed containers with
  `restart: "no"`, depended on via `service_completed_successfully`. `ls`/`ps`
  must distinguish *exited cleanly, as designed* from *crashed*, or every
  status view shows a permanent phantom failure. Read `restart` policy and the
  `depends_on` conditions of dependents to classify, not just exit state.

### 4.9 Security

- Default bind **127.0.0.1**, not `0.0.0.0`. `--lan` opt-in for phone testing —
  which then needs a LAN-resolvable name, i.e. a whole second problem.
- **`--lan` is genuinely dangerous and needs a guard.** Dev compose files
  routinely ship `POSTGRES_HOST_AUTH_METHOD: trust`, `AUTH_TYPE: trust`, blank
  Redis passwords, and open Kafka listeners, because loopback was the security
  boundary. Moving the bind to `0.0.0.0` silently removes it. `plan` must
  detect trust/no-auth datastores and refuse `--lan` without an explicit
  second confirmation.
- Don't route previously-unpublished services (§3). A database that had no
  `ports:` should not become reachable because a tool got clever.
- The CA private key is a machine-compromise vector. 0600, per-user,
  never in the repo, and `uninstall` must actually untrust it.
- **Detect other loopback proxies — do not assume unport is alone.** portless
  taught this the expensive way (see §4.7): another dev proxy on the same
  loopback edge port serves the browser while unport reports a clean install,
  and the user debugs someone else's 404. The old port checks could never catch
  it — `docker ps` sees only containers, unprivileged `lsof` cannot see a
  root-owned daemon, and neither looked at `::1`. A **TLS handshake sees all of
  them**: every local-HTTPS proxy signs with its own CA, and the issuer CN is a
  privilege-free fingerprint (portless → `portless Local CA`, Caddy, mkcert,
  puma-dev, a foreign Traefik). `doctor`/`init` probe both loopback families on
  the HTTPS edge port and name anything whose CA is not unport's; `open` repeats
  the check before launching a browser, since that is the client that walks into
  it. This is the general form of the fix — it is not portless-specific, and it
  is the shape every future "unport looks broken but isn't" report should be
  triaged against.
- **:80 has no cert, so behaviour is the fingerprint.** The same probe covers
  the plaintext port, where there is nothing to sign: unport's edge redirects
  every :80 request to `https://<same-host>`, so a permanent redirect to https
  on the host the client asked for is the plaintext equivalent of presenting our
  CA. Anything else answering :80 — a page, a 404, a redirect elsewhere — is
  foreign, and its `Server` header (or an `x-portless`-style marker) usually
  names it. Both ports, both families, one detector.

---

### 4.10 Projects that already ship their own reverse proxy

The biggest gap the corpus survey exposed (§8). **20% of surveyed projects
bundle a gateway**: Appwrite (Traefik), Supabase (Kong), Sentry (nginx), mailu
(nginx), Windmill (Caddy). The shape is unmistakable — Sentry declares 65
services and publishes exactly one port; Appwrite declares 31 and publishes
two.

Getting this wrong is severe in two directions:

- The bundled proxy wants `:80`/`:443`, which is precisely what unport's edge
  holds. Straight collision on `up`.
- Routing unport hostnames to the *backend* services bypasses the project's own
  gateway — and that gateway is usually doing auth, path routing, rate
  limiting, and CORS. You get a URL that appears to work and silently skips the
  security layer.

Correct behaviour is the opposite of the default: **detect the bundled gateway
and route the project hostname to it**, leaving the internal topology
completely alone. Sentry's 65 services become one URL. That's not a degraded
outcome — it's the best case unport has, and it's what the project author
intended.

Detection signals, in order of confidence: an image matching
traefik/nginx/caddy/kong/haproxy/envoy that publishes 80 or 443; a service
every other service `depends_on`; a service with a `docker.sock` mount. Ask
before assuming, and let `x-unport.gateway: true` settle it.

**A gateway is not necessarily HTTP-only.** This nearly shipped as a silent
data-path bug. mailu's `front` publishes 80 and 443 *and* SMTP 25, POP3
110/995, IMAP 143/993, submission 465/587 — nine ports on one nginx service.
Collapsing the service to a single HTTP hostname unpublished all seven mail
ports, and a mail server that cannot accept SMTP is simply broken, with nothing
in the output to say so. The gateway shortcut therefore applies to the HTTP
entry port only; every non-HTTP port on the gateway keeps its published
mapping, and the TLS twin of the entry port is dropped rather than
republished.

### 4.11 Drift — when unport's answer stops matching reality

The override is generated once and then goes stale on its own. Nothing in the
developer's loop re-runs unport: they edit `docker-compose.yml`, run
`docker compose up`, and compose happily merges a months-old override. This is
the one real cost of not owning `up`, and it has to be paid in the read-only
commands instead — which is the better place anyway, because a wrapper only
catches the user who typed the wrapper.

Three ways the answer goes wrong, in increasing order of how badly:

**Stale.** A compose file is newer than the override. The project runs, but a
service added since the last `link` publishes its ports normally and is missing
from every unport address. Detectable by mtime.

**Renamed.** The directory moved, or `COMPOSE_PROJECT_NAME` changed, so compose
now derives a different project name than the override was generated for. The
containers are still running under the old name; nothing that resolves the
directory can see them. Detectable by comparing `unport.project` in the override
against the name compose derives now.

**Divergent.** The plan computed from the compose files does not match the
labels on the containers that are actually running. This is the one that
matters most, because it is the case where `unport url api` prints an address
and the user pastes it into a terminal and gets nothing. It subsumes the other
two — any cause of drift ends here — and it is checkable directly: the routing
labels are on the containers.

The rule for where this surfaces: **`url` never lets a bad address reach
stdout silently.** Its whole contract is `curl $(unport url api)/health`, so
the warning goes to stderr, where command substitution will not swallow it, and
the address is still printed — refusing to answer would break the scripting
contract to prevent a problem the user can see for themselves. `plan` reports
drift as a first-class section, since inspecting is what it is for.

### 4.12 Dev servers that reject unknown hostnames

Vite, Angular, webpack-dev-server and CRA allowlist the `Host` header as
DNS-rebinding protection. Give one a real `frontend.foo.test` hostname and it
answers `403 Blocked request. This host is not allowed`, telling the developer
to add the name to `server.allowedHosts`. That is a manual edit per project,
which is exactly the friction unport exists to remove: unport handed the service
a hostname it did not trust yet.

The fix trades on what these servers *do* trust. Reading Vite 4.5's own host
check confirms it: a Host that is `localhost`, `*.localhost`, or any IPv4/IPv6
literal is allowed with no config, because DNS rebinding cannot target an
address. Verified against a live container: `Host: frontend.openshorts.test`
returns 403, while `localhost`, `127.0.0.1` and the container's own IP all
return 200.

Traefik's Docker provider already builds each backend URL from the container's
IP. So routing a dev server with `passHostHeader: false` makes Traefik forward
that IP as the Host instead of the `.test` name, and the check passes with no
edit to the project. The dev server never learns its `.test` name — which is the
cost, and the reason this is scoped to services that actually host-check rather
than applied to everything. A gateway (§4.10) is the opposite case: it needs the
real Host to route, so it never gets the guard.

Detection is static, from compose only, so the override stays deterministic:
a small set of unambiguous dev-server ports (5173 Vite, 4200 Angular, 4321
Astro, 6006 Storybook) turns it on. Generic ports like 3000 and 8080 are left
alone — they front ordinary apps far more often than dev servers, and guarding
them would hide the real hostname from a service that wanted it.
`x-unport.devServer: true` forces it on for those; `false` opts a flagged
service out. Every time the guard fires, `plan` and `link` say so in a note, so
the one behaviour that is not visible in the address is visible in the output.

## 5. Decisions I'd make now

| Question | Call |
|---|---|
| Edge implementation | Traefik container for v1 — Docker-label routing, TLS, websockets, TCP+SNI, event watching, load balancing, all free. Keep it behind an interface. Move to a custom Go proxy when we want startup interstitials, unified logs, and the TCP broker. |
| Compose transform | Generate resolved file from `docker compose config` (§3, strategy A). |
| Default TLD | `.test`. |
| Routing default | Only previously-published services. |
| TCP | Stable hashed ports allocated at transform time (primary), `unport connect` as sugar. Forced by §4.5's ordering constraint. |
| First command to build | `unport plan`. It's read-only, it forces the whole compose-analysis model to exist, and it's the demo that convinces someone to try `up`. |

## 6. MVP cut

`init` → `plan` → `link` → `ls` / `url` / `open` → `doctor`.
Running the project stays `docker compose up`.
HTTP/HTTPS routing only, single compose file, no TCP, no scaling.
Everything in §4 that isn't handled yet must show up as a `plan` warning rather
than a surprise at runtime — a tool like this earns trust by being explicit
about what it can't do.

---

## 7. Validation case: `canals-takehome-eda`

A production-shaped mesh — Postgres/PostGIS, PgBouncer, Kafka (KRaft), a
FastAPI service, a one-shot migrator, and 8 workers. Kept as the reference
fixture because it exercises §4.4, §4.5, §4.8 and §4.9 in one file. Verified
against `docker compose config`, not read by eye.

**12 services, 4 published, 8 untouched.**

| Service | Today | Under unport |
|---|---|---|
| `api` | `8000:8000` | `https://api.canals-takehome-eda.test` |
| `db` | `5433:5432` | TCP, stable hashed port |
| `pgbouncer` | `6432:5432` | TCP, stable hashed port |
| `kafka` | `29092:29092` | TCP + **env rewrite required** |
| `init`, `relay`, 6 workers | none | untouched, stay internal |

### What it confirms

- **Inter-service traffic is entirely unaffected.** Every internal address is
  compose DNS (`pgbouncer:5432`, `kafka:9092`, `db:5432`). Stripping `ports:`
  and attaching a network doesn't touch the project network's own resolution.
  This is the core safety property and it holds.
- **YAML merge keys are free.** The file leans on `x-app: &app` / `<<: *app`
  across 8 services. `docker compose config` resolves them at parse time —
  they never reach unport. Direct evidence for §3 strategy A over hand-merging.
- **The default routing policy is right.** 8 services publish nothing and get
  nothing. Only the 4 the author already chose to open get relocated.
- **Host ports `5433` and `6432` exist *solely* as collision-avoidance** — the
  file says so in a comment ("avoids clashing with a local Postgres on 5432").
  Deleting the reason those numbers exist is the clearest value story we have.
- **No `TrustedHostMiddleware`, no CORS middleware** in the FastAPI app, so the
  §4.4 host-header allowlist killer doesn't fire. Moving to a new hostname
  needs zero app changes.
- **Entrypoints are already env-driven.** `CANALS_BASE` for the verification
  script, pydantic-settings for `database_url`/`kafka_bootstrap`. `unport env`
  slots straight in.

### What it breaks

- **Kafka.** `PLAINTEXT_HOST://localhost:29092` is advertised to clients; move
  the host port and the client is told to reconnect somewhere that no longer
  exists. Unfixable by proxying — the address is in the payload. Requires the
  transform-time allocation in §4.5 plus an env rewrite keyed on image.
  Mitigating detail here: the verification script is pure HTTP and never opens
  a Kafka client from the host, so the break is latent, not immediate.
- **`unport env` has no defensible default.** `db` and `pgbouncer` both listen
  on 5432 and both are legitimate `DATABASE_URL` targets for different callers.
- **`init` reads as a permanent failure** in any naive status view.
- **`--lan` would expose a `trust`-auth PostGIS instance** to the network.

### Honest scorecard

One memorable URL, three collision-free ports, one service needing special
handling, and eleven services that don't notice. That's a real but modest win
on this project — worth stating plainly rather than overselling. The value
concentrates in projects with several HTTP services; here it concentrates in
deleting the port-arithmetic the author had to do by hand.

---

## 8. Corpus survey — how projects actually write compose

30 compose files from popular OSS projects, 239 services, parsed as raw YAML so
declared-but-uninterpolated values stay visible. Corpus: Sentry, Appwrite,
Supabase, Airflow, Directus, Hoppscotch, mailu, Jitsi, Penpot, Windmill,
Langfuse, n8n, docker-elk, Mastodon, Temporal, Immich, Authentik, Confluent
Kafka, LocalStack, Paperless-ngx, Synapse, Plausible, Outline, listmonk, umami,
Firefly, Nextcloud AIO, Uptime Kuma, and two `awesome-compose` samples.

### The headline number

| Services | Share | Unport's treatment |
|---|---|---|
| publish `ports:` | 72 (30%) | routed |
| only `expose:` | 11 (5%) | internal |
| neither | 156 (65%) | internal, untouched |

**Unport touches under a third of a typical project.** That is the strongest
available evidence for the §3 default — the blast radius of "route only what
was already published" is small and predictable. It also means `expose:`
deserves less design weight than §4.1 originally gave it: 5% of services.

### Feature frequency

| Construct | Projects | Design status |
|---|---|---|
| short-syntax ports | 29/30 | handled via §3 A |
| healthcheck | 16/30 | §4.3 — health-aware routing matters |
| unclassifiable port number | 14/30 | **forced probe-based classification (§4.1)** |
| `depends_on` with conditions | 12/30 | §4.3 |
| >1 HTTP port on one service | 12/30 | **promoted from edge case to primary path** |
| >1 HTTP service in project | 11/30 | naming scheme is load-bearing |
| `container_name` | 10/30 | §4.3 |
| explicit `host_ip` bind | 9/30 | **new: intent signal (§4.1)** |
| `x-` extension fields | 7/30 | `x-unport` is idiomatic — good |
| interpolated ports | 7/30 | **the `${VAR:-default}` trap (§4.1)** |
| `expose:` | 7/30 | lower priority than assumed |
| YAML merge keys | 6/30 | free via §3 A |
| **bundled reverse proxy** | **6/30** | **new §4.10 — biggest gap** |
| profiles | 4/30 | §4.3 |
| real port ranges | 1/30 | rarer than assumed, but 50 ports when it hits |
| UDP | 2/30 | rare, real (Jitsi media, logstash) |
| `network_mode: none` / `service:` | 1/30 | confirmed real (docker-elk) |
| `deploy.replicas` | 1/30 | rare |

### What changed in the design because of this

1. **New §4.10 — bundled reverse proxies.** 20% of projects. Route to the
   gateway, never around it.
2. **§4.1 — classify by probing the running container**, not a port registry.
   25 distinct unrecognised ports across the corpus killed the registry idea.
3. **§4.1 — collapse HTTP/HTTPS pairs** to one hostname. `8000+8443`,
   `9000+9443`, `80+443` are one app, not two.
4. **§4.1 — the `${VAR:-default}` parser trap.** The survey's own hand-rolled
   parser fell for it, which is the point.
5. **§4.1 — `127.0.0.1:` binds are the *safest* things to relocate**, not the
   riskiest.
6. **Multi-port naming (`<service>-<port>`) is a primary path**, not a
   fallback — 40% of projects need it.

### Still theoretical after 30 files

`network_mode: host`, `extends`, `include`, `!reset`/`!override` tags, named
ports (`ports[].name`), and `mode: host` appeared **zero** times. They stay in
the design as `plan` warnings, but none of them earns implementation effort in
the MVP.
