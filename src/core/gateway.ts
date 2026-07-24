/** Bundled reverse proxy detection (DESIGN.md §4.10).
 *
 *  20% of surveyed projects ship their own gateway — Appwrite/Traefik,
 *  Supabase/Kong, Sentry/nginx, mailu/nginx, Windmill/Caddy. Routing unport
 *  hostnames at the *backend* services would bypass that gateway, and the
 *  gateway is usually doing auth, path routing and CORS. So when one exists,
 *  the project gets ONE hostname pointed at it and the internal topology is
 *  left completely alone. Sentry's 65 services become one URL — that is the
 *  best case unport has, not a degraded one. */

import type { ComposeProject, ComposeService } from '../compose/types.ts';
import { servicePorts } from '../compose/types.ts';

const PROXY_IMAGE = /(?:^|\/)(traefik|nginx|caddy|kong|haproxy|envoy)(?:[:@-]|$)/i;
const EDGE_PORTS = new Set([80, 443, 8000, 8443]);

export interface Gateway {
  service: string;
  image: string;
  /** container port the project's traffic enters on */
  entryPort: number;
  signals: string[];
  /** 'declared' is definitive; 'inferred' should be confirmed with the user */
  confidence: 'declared' | 'inferred';
}

export function detectGateway(project: ComposeProject): Gateway | undefined {
  const candidates: Gateway[] = [];

  for (const [name, svc] of Object.entries(project.services)) {
    const g = score(name, svc, project);
    if (g) candidates.push(g);
  }
  if (candidates.length === 0) return undefined;

  const declared = candidates.find((c) => c.confidence === 'declared');
  if (declared) return declared;

  // Prefer the one with the most corroborating signals, then the lowest port.
  candidates.sort((a, b) => b.signals.length - a.signals.length || a.entryPort - b.entryPort);
  return candidates[0];
}

function score(name: string, svc: ComposeService, project: ComposeProject): Gateway | undefined {
  const image = svc.image ?? '';
  const ports = servicePorts(name, svc).filter((p) => p.protocol === 'tcp');
  const signals: string[] = [];

  if (svc['x-unport']?.gateway) {
    return {
      service: name,
      image,
      entryPort: ports[0]?.target ?? 80,
      signals: ['x-unport.gateway: true'],
      confidence: 'declared',
    };
  }

  if (ports.length === 0) return undefined;

  if (PROXY_IMAGE.test(image)) signals.push(`image matches a known proxy (${image})`);

  const edge = ports.find((p) => EDGE_PORTS.has(p.target));
  if (edge) signals.push(`publishes edge port ${edge.target}`);

  // Image + edge port is NOT enough. nginx is the most common web server image
  // in existence, so `image: nginx` publishing :80 describes an ordinary web
  // app far more often than a gateway. What actually makes something a gateway
  // is that other services sit BEHIND it with no published ports of their own —
  // a gateway exists to front things that are otherwise unreachable. With
  // nothing behind it there is nothing to front, and treating it as a gateway
  // would swallow the rest of the project's routes.
  const total = Object.keys(project.services).length;
  const publishing = Object.entries(project.services).filter(
    ([n, s]) => servicePorts(n, s).length > 0,
  ).length;
  const behind = total - publishing;

  if (!PROXY_IMAGE.test(image) || !edge || behind < 2) return undefined;
  signals.push(`${behind} of ${total} services sit behind it unpublished`);

  return {
    service: name,
    image,
    entryPort: edge.target,
    signals,
    confidence: 'inferred',
  };
}
