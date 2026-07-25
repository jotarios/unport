/** Generate the compose override that relocates a project's ports.
 *
 *  Two mechanisms, both verified against Docker Compose v5.x:
 *    - `ports: !reset null`  removes a published port entirely (HTTP services)
 *    - `ports: !override [..]` replaces the list (TCP/UDP we keep publishing)
 *  A plain override cannot do either: compose MERGES list values across files.
 *
 *  The network handling is the subtle part. A service with no explicit
 *  `networks:` key is implicitly on `default`. The moment an override gives it
 *  `networks: {unport: null}`, compose replaces that implicit membership and the
 *  service drops off `default` — every `postgres:5432` style internal DNS name
 *  breaks silently. So `default` is written back explicitly whenever the
 *  original service did not name its own networks. */

import type { ComposeProject } from '../compose/types.ts';
import type { Plan } from './plan.ts';
import { override, RESET, tagged, toYaml } from './yaml.ts';

export const NETWORK = 'unport';

export interface OverrideOptions {
  plan: Plan;
  project: ComposeProject;
  /** host interface for ports we keep publishing (§4.9 — loopback by default) */
  bind?: string;
  network?: string;
  /** replace the file header. `eject` uses this to strip the "do not edit,
   *  regenerate with unport" banner from a file the developer now owns. */
  header?: string;
}

export interface OverrideResult {
  yaml: string;
  touched: string[];
  /** services whose environment was rewritten because a port moved (§4.4) */
  envRewrites: Array<{ service: string; key: string; from: string; to: string }>;
}

export function buildOverride(opts: OverrideOptions): OverrideResult {
  const { plan, project } = opts;
  const bind = opts.bind ?? '127.0.0.1';
  const network = opts.network ?? NETWORK;

  const services: Record<string, Record<string, unknown>> = {};
  const touched: string[] = [];
  const envRewrites: OverrideResult['envRewrites'] = [];

  const byService = new Map<string, Plan['routes']>();
  for (const r of plan.routes) {
    byService.set(r.service, [...(byService.get(r.service) ?? []), r]);
  }

  for (const [name, routes] of byService) {
    const svc = project.services[name];
    if (!svc) continue;

    const keep: string[] = [];
    let needsNetwork = false;
    const labels: Record<string, string> = {};

    for (const r of routes) {
      switch (r.kind) {
        case 'http': {
          needsNetwork = true;
          const id = routerId(plan.label, r.service, byService.get(name)!.filter((x) => x.kind === 'http').length > 1 ? r.containerPort : undefined);
          Object.assign(labels, {
            'unport.enable': 'true',
            'unport.project': plan.project,
            'unport.label': plan.label,
            'unport.service': r.service,
            [`unport.host.${id}`]: r.host,
            [`unport.port.${id}`]: String(r.containerPort),
            'traefik.enable': 'true',
            'traefik.docker.network': network,
            [`traefik.http.routers.${id}.rule`]: `Host(\`${r.host}\`)`,
            [`traefik.http.routers.${id}.entrypoints`]: 'websecure',
            [`traefik.http.routers.${id}.tls`]: 'true',
            [`traefik.http.services.${id}.loadbalancer.server.port`]: String(r.containerPort),
          });
          // Dev servers reject the `.test` Host (§4.12). passHostHeader:false
          // makes Traefik forward the backend's own IP instead, which they
          // trust, so the hostname works with no edit to the project's config.
          if (r.hostGuard) {
            labels[`traefik.http.services.${id}.loadbalancer.passhostheader`] = 'false';
          }
          break;
        }
        case 'tcp':
          keep.push(`${bind}:${r.alloc.port}:${r.containerPort}`);
          // TCP services need no Traefik labels, but they still need unport's
          // own bookkeeping or `unport ls` cannot see them: Docker labels are
          // the source of truth for what is actually running (§4.8).
          Object.assign(labels, {
            'unport.enable': 'true',
            'unport.project': plan.project,
            'unport.label': plan.label,
            'unport.service': r.service,
            [`unport.tcp.${r.containerPort}`]: `${bind}:${r.alloc.port}`,
            [`unport.wire.${r.containerPort}`]: r.wire,
          });
          if (r.alloc.reason === 'collision-hashed' && r.alloc.displaced !== undefined) {
            collectEnvRewrite(name, svc.environment, r.alloc.displaced, r.alloc.port, envRewrites);
          }
          break;
        case 'udp':
          keep.push(`${r.published ?? r.containerPort}:${r.containerPort}/udp`);
          break;
        case 'range':
          keep.push(`${bind}:${r.from}-${r.to}:${r.from}-${r.to}`);
          break;
      }
    }

    const entry: Record<string, unknown> = {};
    entry['ports'] = keep.length === 0 ? RESET : override(keep);

    if (needsNetwork) {
      // Decide from the RESOLVED network set, not from whether the original file
      // declared one. `docker compose config` injects `default` into every
      // service that did not name its own networks, but our override merges
      // against the ORIGINAL file — where that key is absent. Trusting the
      // resolved shape here and emitting nothing would drop the service off
      // `default` and silently break every internal DNS name.
      // Other networks need no restatement: compose merges the maps.
      const resolved = svc.networks;
      const names = Array.isArray(resolved) ? resolved : Object.keys(resolved ?? {});
      entry['networks'] = names.includes('default')
        ? { default: null, [network]: null }
        : { [network]: null };
    }

    if (Object.keys(labels).length > 0) entry['labels'] = labels;

    const rewrites = envRewrites.filter((e) => e.service === name);
    if (rewrites.length > 0) {
      entry['environment'] = Object.fromEntries(rewrites.map((e) => [e.key, e.to]));
    }

    services[name] = entry;
    touched.push(name);
  }

  const doc: Record<string, unknown> = {
    services,
    networks: { [network]: { external: true } },
  };

  const header = opts.header ?? [
    '# Generated by unport. Do not edit — regenerate with `unport link`.',
    `# project: ${plan.project}   label: ${plan.label}`,
    '#',
    '# `docker compose up` picks this up via COMPOSE_FILE in .env.',
    '# Remove it all with `unport unlink`.',
    '',
  ].join('\n');

  return { yaml: `${header}${toYaml(doc)}\n`, touched, envRewrites };
}

function routerId(project: string, service: string, port?: number): string {
  const base = `${project}-${service}`.replace(/[^a-zA-Z0-9-]/g, '-');
  return port === undefined ? base : `${base}-${port}`;
}

/** Rewrite self-advertised addresses when a port could not be preserved.
 *  Kafka's KAFKA_ADVERTISED_LISTENERS is the canonical case (§4.4/§4.5): the
 *  address travels in the protocol payload, so no proxy can fix it later. */
function collectEnvRewrite(
  service: string,
  env: Record<string, string | null> | undefined,
  from: number,
  to: number,
  out: OverrideResult['envRewrites'],
): void {
  if (!env) return;
  for (const [k, v] of Object.entries(env)) {
    if (v === null || !/ADVERTISED|PUBLIC_URL|EXTERNAL_URL|ROOT_URL|HOSTNAME/i.test(k)) continue;
    if (!v.includes(`:${from}`)) continue;
    out.push({ service, key: k, from: v, to: v.replaceAll(`:${from}`, `:${to}`) });
  }
}

/** Re-export so callers can build documents without importing the emitter. */
export { tagged, toYaml };
