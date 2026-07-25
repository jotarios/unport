/** Build the routing plan for a resolved compose project.
 *  Pure: no IO beyond the injectable port probe, so it is fully testable. */

import type { ComposeProject, ComposeService } from '../compose/types.ts';
import { servicePorts } from '../compose/types.ts';
import { classify, collapseTlsTwins, groupContiguous } from './classify.ts';
import { detectHostGuard, type HostGuard } from './devserver.ts';
import { detectGateway, type Gateway } from './gateway.ts';
import { findLabelCollisions, hostname, validateHostname } from './naming.ts';
import { allocate, isHostPortFree, type Allocation, type PortProbe } from './ports.ts';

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

export async function buildPlan(project: ComposeProject, opts: PlanOptions = {}): Promise<Plan> {
  const tld = opts.tld ?? 'test';
  const label = opts.label ?? project.name;
  const probe = opts.probe ?? isHostPortFree;
  const warnings: Warning[] = [];
  const routes: Route[] = [];
  const internal: string[] = [];
  const taken = new Set<number>();

  const names = Object.keys(project.services);
  const warn = (w: Warning) => warnings.push(w);

  // ---- §4.10: a bundled gateway inverts the whole strategy --------------
  const gateway = detectGateway(project);
  if (gateway) {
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

    for (const n of names) if (n !== gateway.service) internal.push(n);
    warn({
      level: 'info',
      code: 'gateway-detected',
      service: gateway.service,
      message:
        `project ships its own reverse proxy (${gateway.image}) — routing the project ` +
        `hostname to it and leaving internal topology alone. Signals: ${gateway.signals.join('; ')}` +
        (gateway.confidence === 'inferred' ? '. Confirm with x-unport.gateway.' : ''),
    });
    collectHygieneWarnings(project, routes, warn);
    return { project: project.name, label, tld, gateway, routes, internal, warnings };
  }

  // ---- normal path -------------------------------------------------------
  for (const [name, svc] of Object.entries(project.services)) {
    const x = svc['x-unport'];
    if (x?.protocol === 'skip') {
      internal.push(name);
      continue;
    }

    // `network_mode` and `networks` are mutually exclusive — compose rejects the
    // whole project if both appear. So a service with ANY network_mode cannot be
    // given the unport network, and without that network the edge cannot reach
    // it. Leave it completely alone rather than emitting an invalid override.
    if (svc.network_mode) {
      internal.push(name);
      warn({
        level: 'warn',
        code: 'network-mode',
        service: name,
        message: `network_mode: ${svc.network_mode} is incompatible with attaching a network — left untouched, its ports stay published`,
      });
      continue;
    }

    const specs = servicePorts(name, svc);
    if (specs.length === 0 && !opts.all) {
      internal.push(name);
      continue;
    }

    const allTcp = specs.filter((s) => s.protocol === 'tcp');
    const udpSpecs = specs.filter((s) => s.protocol === 'udp');

    // §4.1 — collapse contiguous runs before anything else, so a 50-port range
    // becomes one line instead of 50 hostnames.
    const { runs } = groupContiguous(allTcp.map((s) => s.target));
    const inRun = (p: number) => runs.some((r) => p >= r.from && p <= r.to);
    for (const r of runs) {
      routes.push({ kind: 'range', service: name, from: r.from, to: r.to });
      warn({
        level: 'warn',
        code: 'port-range',
        service: name,
        message: `ports ${r.from}-${r.to} (${r.to - r.from + 1} ports) left published — a range cannot be given a hostname`,
      });
    }
    const tcpSpecs = allTcp.filter((s) => !inRun(s.target));

    for (const u of udpSpecs) {
      routes.push({ kind: 'udp', service: name, containerPort: u.target, published: u.published });
      warn({
        level: 'warn',
        code: 'udp-unsupported',
        service: name,
        message: `${u.target}/udp cannot be reverse-proxied — leaving host port ${u.published ?? u.target} published`,
      });
    }

    // Collapse http/https twins before deciding how many hostnames we need.
    const httpish = tcpSpecs.filter((s) => {
      const c = x?.port === s.target ? { kind: 'http' as const } : classify(s.target);
      return c.kind !== 'tcp';
    });
    const { kept, dropped } = collapseTlsTwins(httpish.map((s) => s.target));
    for (const d of dropped) {
      warn({
        level: 'info',
        code: 'tls-twin-collapsed',
        service: name,
        message: `ports ${d.plain} and ${d.tls} are one application — routing ${d.plain}, the edge terminates TLS`,
      });
    }

    const multi = kept.length > 1;

    for (const spec of tcpSpecs) {
      const forced = x?.port !== undefined && x.port === spec.target;
      const c = forced ? { kind: 'http' as const, wire: undefined } : classify(spec.target);

      if (c.kind === 'tcp') {
        const req: Parameters<typeof allocate>[0] = {
          project: project.name,
          service: name,
          containerPort: spec.target,
        };
        if (spec.published !== undefined) req.preferred = spec.published;
        if (x?.tcp_port !== undefined) req.pinned = x.tcp_port;

        const alloc = await allocate(req, taken, probe);
        routes.push({ kind: 'tcp', service: name, containerPort: spec.target, wire: c.wire!, alloc });

        if (alloc.reason === 'collision-hashed' && alloc.displaced !== undefined) {
          warn({
            level: 'warn',
            code: 'port-displaced',
            service: name,
            message: `host port ${alloc.displaced} is already in use — moved to ${alloc.port}`,
          });
        }
        continue;
      }

      if (!kept.includes(spec.target)) continue; // dropped TLS twin

      const host = x?.host
        ?? hostname({
          service: name,
          project: label,
          tld,
          ...(multi ? { port: spec.target } : {}),
          ...(spec.name ? { portName: spec.name } : {}),
        });

      const errs = validateHostname(host);
      if (errs.length) {
        warn({ level: 'error', code: 'bad-hostname', service: name, message: `${host}: ${errs.join(', ')}` });
      }

      const twin = dropped.find((d) => d.plain === spec.target);
      const route: HttpRoute = {
        kind: 'http',
        service: name,
        containerPort: spec.target,
        published: spec.published,
        host,
        guessed: !forced && c.kind === 'unknown',
      };
      if (twin) route.tlsTwin = twin.tls;

      const guard = detectHostGuard(svc, spec.target);
      if (guard) {
        route.hostGuard = guard;
        warn({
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
      routes.push(route);

      if (route.guessed) {
        warn({
          level: 'warn',
          code: 'port-guessed',
          service: name,
          message: `port ${spec.target} is not a known protocol — assuming HTTP, will confirm by probing at \`up\`. Pin with x-unport.port`,
        });
      }
    }
  }

  // ---- cross-service checks ---------------------------------------------
  for (const [label, owners] of findLabelCollisions(names)) {
    warn({
      level: 'error',
      code: 'label-collision',
      message: `services ${owners.join(', ')} all normalize to DNS label "${label}"`,
    });
  }

  const byHost = new Map<string, string[]>();
  for (const r of routes) {
    if (r.kind !== 'http') continue;
    byHost.set(r.host, [...(byHost.get(r.host) ?? []), r.service]);
  }
  for (const [host, owners] of byHost) {
    if (new Set(owners).size > 1) {
      warn({ level: 'error', code: 'hostname-collision', message: `${host} claimed by ${[...new Set(owners)].join(', ')}` });
    }
  }

  const byWire = new Map<string, Set<string>>();
  for (const r of routes) {
    if (r.kind !== 'tcp') continue;
    byWire.set(r.wire, (byWire.get(r.wire) ?? new Set()).add(r.service));
  }
  for (const [wire, owners] of byWire) {
    if (owners.size > 1) {
      warn({
        level: 'warn',
        code: 'ambiguous-env',
        message: `\`unport env\` is ambiguous: ${owners.size} ${wire} services (${[...owners].join(', ')}) — nominate one with x-unport`,
      });
    }
  }

  collectHygieneWarnings(project, routes, warn);
  return { project: project.name, label, tld, routes, internal, warnings };
}

/** Checks that apply whether or not a gateway short-circuited the plan. */
function collectHygieneWarnings(
  project: ComposeProject,
  routes: readonly Route[],
  warn: (w: Warning) => void,
): void {
  for (const [name, svc] of Object.entries(project.services)) {
    const env = svc.environment ?? {};
    for (const [k, v] of Object.entries(env)) {
      const val = String(v ?? '');
      const adv = /(?:localhost|127\.0\.0\.1):(\d+)/.exec(val);
      if (/ADVERTISED|PUBLIC_URL|EXTERNAL_URL|ROOT_URL/i.test(k) && adv) {
        // The address travels in the protocol payload, so nothing downstream can
        // fix it — but it only *breaks* if the port actually moved. Preserving
        // the original port (§4.5) means the advertised value stays correct,
        // which is the main reason preserve-first is the default.
        const port = Number(adv[1]);
        const route = routes.find(
          (r): r is TcpRoute =>
            r.kind === 'tcp' &&
            r.service === name &&
            (r.alloc.port === port || r.alloc.displaced === port),
        );
        if (!route) {
          warn({
            level: 'error',
            code: 'self-advertising',
            service: name,
            message: `${k} advertises ${adv[0]} but unport does not manage that port — it will break`,
          });
        } else if (route.alloc.reason !== 'preserved') {
          warn({
            level: 'info',
            code: 'self-advertising-rewritten',
            service: name,
            message: `${k} advertises ${adv[0]}; port moved to ${route.alloc.port}, unport will rewrite it in the override`,
          });
        }
      }
      if (/AUTH/i.test(k) && val.toLowerCase() === 'trust') {
        warn({
          level: 'warn',
          code: 'no-auth-datastore',
          service: name,
          message: `${k}=trust — safe on loopback, unsafe under --lan`,
        });
      }
    }
  }
}
