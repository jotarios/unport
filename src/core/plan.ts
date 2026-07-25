/** Build the routing plan for a resolved compose project.
 *  Pure: no IO beyond the injectable port probe, so it is fully testable.
 *
 *  buildPlan orchestrates; the two phases (planGateway, planService) build
 *  routes, and plan-checks.ts validates the assembled result. */

import type { ComposeProject, ComposeService, PortSpec, XUnport } from '../compose/types.ts';
import { servicePorts } from '../compose/types.ts';
import { classify, collapseTlsTwins, groupContiguous, type TwinCollapse } from './classify.ts';
import { detectHostGuard, type HostGuard } from './devserver.ts';
import { detectGateway, type Gateway } from './gateway.ts';
import { hostname, validateHostname } from './naming.ts';
import { allocate, isHostPortFree, type Allocation, type PortProbe } from './ports.ts';
import { collectHygieneWarnings, crossServiceChecks } from './plan-checks.ts';

export interface HttpRoute {
  kind: 'http';
  service: string;
  containerPort: number;
  published: number | undefined;
  host: string;
  /** classification was a guess; `up` will confirm by probing */
  guessed: boolean;
  /** TLS twin folded into this route (§4.1) */
  tlsTwin?: number;
  /** service host-checks (Vite/webpack/…); route it with passHostHeader:false
   *  so the dev server sees a host it trusts, not the `.test` name (§4.12) */
  hostGuard?: HostGuard;
}

export interface TcpRoute {
  kind: 'tcp';
  service: string;
  containerPort: number;
  wire: string;
  alloc: Allocation;
}

export interface UdpRoute {
  kind: 'udp';
  service: string;
  containerPort: number;
  published: number | undefined;
}

export interface RangeRoute {
  kind: 'range';
  service: string;
  from: number;
  to: number;
}

export type Route = HttpRoute | TcpRoute | UdpRoute | RangeRoute;

export interface Warning {
  level: 'info' | 'warn' | 'error';
  code: string;
  service?: string;
  message: string;
}

export interface Plan {
  /** compose's project identity — never altered by unport */
  project: string;
  /** the hostname label; equals `project` unless --name / x-unport.name is set */
  label: string;
  tld: string;
  gateway?: Gateway;
  routes: Route[];
  internal: string[];
  warnings: Warning[];
}

export interface PlanOptions {
  tld?: string;
  /** hostname label override; falls back to the compose project name */
  label?: string;
  probe?: PortProbe;
  /** route every service, not just previously-published ones */
  all?: boolean;
}

/** Per-plan context shared by the build phases: the read-only `project` plus the
 *  mutable accumulators. buildPlan owns them; planGateway / planService read
 *  `project` and append routes, internal names and warnings. */
interface PlanCtx {
  project: ComposeProject;
  label: string;
  tld: string;
  probe: PortProbe;
  taken: Set<number>;
  routes: Route[];
  internal: string[];
  warn: (w: Warning) => void;
  all: boolean | undefined;
}

export async function buildPlan(project: ComposeProject, opts: PlanOptions = {}): Promise<Plan> {
  const tld = opts.tld ?? 'test';
  const label = opts.label ?? project.name;
  const probe = opts.probe ?? isHostPortFree;
  const warnings: Warning[] = [];
  const routes: Route[] = [];
  const internal: string[] = [];
  const taken = new Set<number>();
  const warn = (w: Warning) => warnings.push(w);
  const ctx: PlanCtx = { project, label, tld, probe, taken, routes, internal, warn, all: opts.all };

  const names = Object.keys(project.services);

  // ---- §4.10: a bundled gateway inverts the whole strategy --------------
  const gateway = detectGateway(project);
  if (gateway) {
    await planGateway(gateway, ctx);
    collectHygieneWarnings(project, routes, warn);
    return { project: project.name, label, tld, gateway, routes, internal, warnings };
  }

  // ---- normal path -------------------------------------------------------
  for (const [name, svc] of Object.entries(project.services)) {
    await planService(name, svc, ctx);
  }

  // ---- cross-service checks + hygiene -----------------------------------
  crossServiceChecks(names, routes, warn);
  collectHygieneWarnings(project, routes, warn);
  return { project: project.name, label, tld, routes, internal, warnings };
}

/** §4.10 gateway path: route the project hostname to the bundled proxy and keep
 *  every non-HTTP port it carries published. */
async function planGateway(gateway: Gateway, ctx: PlanCtx): Promise<void> {
  const { project, label, tld, probe, taken, routes, internal, warn } = ctx;

  routes.push({
    kind: 'http',
    service: gateway.service,
    containerPort: gateway.entryPort,
    published: undefined,
    host: `${label}.${tld}`,
    guessed: false,
  });

  // A gateway is not necessarily HTTP-only. mailu's `front` carries SMTP,
  // IMAP and POP3 alongside 80/443; collapsing the whole service to one HTTP
  // hostname would silently unpublish them and the mail server would stop
  // receiving mail. Keep every non-HTTP port on the gateway published.
  const gsvc = project.services[gateway.service];
  const seen = new Set<string>();
  for (const spec of gsvc ? servicePorts(gateway.service, gsvc) : []) {
    const dedup = `${spec.target}/${spec.protocol}`;
    if (spec.target === gateway.entryPort || seen.has(dedup)) continue;
    seen.add(dedup);

    if (spec.protocol === 'udp') {
      routes.push({ kind: 'udp', service: gateway.service, containerPort: spec.target, published: spec.published });
      continue;
    }
    const c = classify(spec.target);
    if (c.kind !== 'tcp') continue; // TLS twin or extra HTTP port — the gateway already answers

    const req: Parameters<typeof allocate>[0] = {
      project: project.name,
      service: gateway.service,
      containerPort: spec.target,
    };
    if (spec.published !== undefined) req.preferred = spec.published;
    const alloc = await allocate(req, taken, probe);
    routes.push({ kind: 'tcp', service: gateway.service, containerPort: spec.target, wire: c.wire!, alloc });
  }

  const kept = routes.filter((r) => r.kind === 'tcp' || r.kind === 'udp').length;
  if (kept > 0) {
    warn({
      level: 'info',
      code: 'gateway-non-http',
      service: gateway.service,
      message: `gateway also carries ${kept} non-HTTP port(s) — kept published, they cannot be host-header routed`,
    });
  }

  for (const n of Object.keys(project.services)) if (n !== gateway.service) internal.push(n);
  warn({
    level: 'info',
    code: 'gateway-detected',
    service: gateway.service,
    message:
      `project ships its own reverse proxy (${gateway.image}) — routing the project ` +
      `hostname to it and leaving internal topology alone. Signals: ${gateway.signals.join('; ')}` +
      (gateway.confidence === 'inferred' ? '. Confirm with x-unport.gateway.' : ''),
  });
}

/** The normal per-service transform: an orchestrator that runs the guards, then
 *  hands the surviving specs to the range, UDP, TLS-twin and per-port route
 *  builders below. Each builder owns one concern and appends to `ctx`. */
async function planService(name: string, svc: ComposeService, ctx: PlanCtx): Promise<void> {
  const x = svc['x-unport'];

  // Services unport must leave completely alone.
  if (x?.protocol === 'skip') {
    ctx.internal.push(name);
    return;
  }
  // `network_mode` and `networks` are mutually exclusive — compose rejects the
  // whole project if both appear. So a service with ANY network_mode cannot be
  // given the unport network, and without that network the edge cannot reach
  // it. Leave it completely alone rather than emitting an invalid override.
  if (svc.network_mode) {
    ctx.internal.push(name);
    ctx.warn({
      level: 'warn',
      code: 'network-mode',
      service: name,
      message: `network_mode: ${svc.network_mode} is incompatible with attaching a network — left untouched, its ports stay published`,
    });
    return;
  }

  const specs = servicePorts(name, svc);
  if (specs.length === 0 && !ctx.all) {
    ctx.internal.push(name);
    return;
  }

  // Ranges and UDP peel off first; what remains is the per-port TCP/HTTP work.
  const tcp = planRanges(name, specs.filter((s) => s.protocol === 'tcp'), ctx);
  planUdp(name, specs.filter((s) => s.protocol === 'udp'), ctx);
  const { kept, dropped } = planTlsTwins(name, tcp, x, ctx);
  const multi = kept.length > 1;

  for (const spec of tcp) {
    const forced = x?.port !== undefined && x.port === spec.target;
    const c = forced ? { kind: 'http' as const, wire: undefined } : classify(spec.target);

    if (c.kind === 'tcp') {
      await tcpRoute(name, spec, c.wire!, svc, ctx);
      continue;
    }
    if (!kept.includes(spec.target)) continue; // dropped TLS twin
    httpRoute(name, spec, svc, { guessed: !forced && c.kind === 'unknown', multi, dropped }, ctx);
  }
}

/** §4.1 — collapse contiguous runs before anything else, so a 50-port range
 *  becomes one line instead of 50 hostnames. Emits a `port-range` warning per
 *  run and returns the TCP specs left after the ranges are peeled off. */
function planRanges(name: string, allTcp: PortSpec[], ctx: PlanCtx): PortSpec[] {
  const { runs } = groupContiguous(allTcp.map((s) => s.target));
  const inRun = (p: number): boolean => runs.some((r) => p >= r.from && p <= r.to);
  for (const r of runs) {
    ctx.routes.push({ kind: 'range', service: name, from: r.from, to: r.to });
    ctx.warn({
      level: 'warn',
      code: 'port-range',
      service: name,
      message: `ports ${r.from}-${r.to} (${r.to - r.from + 1} ports) left published — a range cannot be given a hostname`,
    });
  }
  return allTcp.filter((s) => !inRun(s.target));
}

/** UDP cannot be reverse-proxied; keep each port published and say so. */
function planUdp(name: string, udpSpecs: PortSpec[], ctx: PlanCtx): void {
  for (const u of udpSpecs) {
    ctx.routes.push({ kind: 'udp', service: name, containerPort: u.target, published: u.published });
    ctx.warn({
      level: 'warn',
      code: 'udp-unsupported',
      service: name,
      message: `${u.target}/udp cannot be reverse-proxied — leaving host port ${u.published ?? u.target} published`,
    });
  }
}

/** Collapse http/https twins before deciding how many hostnames a service needs.
 *  Emits a `tls-twin-collapsed` info per folded pair and returns the kept
 *  plaintext ports plus the dropped twins (so each HTTP route can record the
 *  TLS port that folded into it). */
function planTlsTwins(name: string, tcpSpecs: PortSpec[], x: XUnport | undefined, ctx: PlanCtx): TwinCollapse {
  const httpish = tcpSpecs.filter((s) => {
    const c = x?.port === s.target ? { kind: 'http' as const } : classify(s.target);
    return c.kind !== 'tcp';
  });
  const collapsed = collapseTlsTwins(httpish.map((s) => s.target));
  for (const d of collapsed.dropped) {
    ctx.warn({
      level: 'info',
      code: 'tls-twin-collapsed',
      service: name,
      message: `ports ${d.plain} and ${d.tls} are one application — routing ${d.plain}, the edge terminates TLS`,
    });
  }
  return collapsed;
}

/** TCP arm: allocate a host port (preserving the requested one, or hashing to a
 *  stable fallback on collision) and warn when a preferred port had to move. */
async function tcpRoute(name: string, spec: PortSpec, wire: string, svc: ComposeService, ctx: PlanCtx): Promise<void> {
  const x = svc['x-unport'];
  const req: Parameters<typeof allocate>[0] = {
    project: ctx.project.name,
    service: name,
    containerPort: spec.target,
  };
  if (spec.published !== undefined) req.preferred = spec.published;
  if (x?.tcp_port !== undefined) req.pinned = x.tcp_port;

  const alloc = await allocate(req, ctx.taken, ctx.probe);
  ctx.routes.push({ kind: 'tcp', service: name, containerPort: spec.target, wire, alloc });

  if (alloc.reason === 'collision-hashed' && alloc.displaced !== undefined) {
    ctx.warn({
      level: 'warn',
      code: 'port-displaced',
      service: name,
      message: `host port ${alloc.displaced} is already in use — moved to ${alloc.port}`,
    });
  }
}

/** HTTP arm: derive the hostname (honouring x-unport.host), fold in a TLS twin,
 *  flag dev-server host guards (§4.12), and warn when the protocol was a guess. */
function httpRoute(
  name: string,
  spec: PortSpec,
  svc: ComposeService,
  flags: { guessed: boolean; multi: boolean; dropped: TwinCollapse['dropped'] },
  ctx: PlanCtx,
): void {
  const x = svc['x-unport'];
  const host = x?.host
    ?? hostname({
      service: name,
      project: ctx.label,
      tld: ctx.tld,
      ...(flags.multi ? { port: spec.target } : {}),
      ...(spec.name ? { portName: spec.name } : {}),
    });

  const errs = validateHostname(host);
  if (errs.length) {
    ctx.warn({ level: 'error', code: 'bad-hostname', service: name, message: `${host}: ${errs.join(', ')}` });
  }

  const twin = flags.dropped.find((d) => d.plain === spec.target);
  const route: HttpRoute = {
    kind: 'http',
    service: name,
    containerPort: spec.target,
    published: spec.published,
    host,
    guessed: flags.guessed,
  };
  if (twin) route.tlsTwin = twin.tls;

  const guard = detectHostGuard(svc, spec.target);
  if (guard) {
    route.hostGuard = guard;
    ctx.warn({
      level: 'info',
      code: 'host-guard',
      service: name,
      message:
        `${name} looks like a dev server that blocks unknown hostnames ` +
        `(${guard.signals.join('; ')}) — routing it so it sees a loopback ` +
        `host, so ${host} works without editing its config. ` +
        `Turn off with x-unport.devServer: false`,
    });
  }
  ctx.routes.push(route);

  if (route.guessed) {
    ctx.warn({
      level: 'warn',
      code: 'port-guessed',
      service: name,
      message: `port ${spec.target} is not a known protocol — assuming HTTP, will confirm by probing at \`up\`. Pin with x-unport.port`,
    });
  }
}
