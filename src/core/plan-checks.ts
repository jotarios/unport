/** Validate an assembled routing plan and emit warnings.
 *
 *  Split out from plan.ts so that file builds routes and this one judges the
 *  result — two different jobs. Everything here is pure: given the finished
 *  routes plus the project, produce warnings. Nothing here mutates routing.
 *
 *  The back-reference to plan.ts is type-only (`import type`), so it is erased
 *  at runtime and cannot form an import cycle with plan.ts, which imports these
 *  functions as values. */

import type { ComposeProject } from '../compose/types.ts';
import { findLabelCollisions } from './naming.ts';
import type { Route, TcpRoute, Warning } from './plan.ts';

/** Cross-service clashes — only visible once every route exists: two services
 *  normalizing to one DNS label, two claiming one hostname, two of the same
 *  wire protocol competing for one `unport env` variable. */
export function crossServiceChecks(
  names: string[],
  routes: readonly Route[],
  warn: (w: Warning) => void,
): void {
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
}

/** Checks that apply whether or not a gateway short-circuited the plan. */
export function collectHygieneWarnings(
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
