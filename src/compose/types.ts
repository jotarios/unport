/** Shape of `docker compose config --format json` output.
 *  Compose normalizes every port to long syntax here, which is why unport never
 *  parses the short-syntax zoo itself (DESIGN.md §3, §4.1). */

export interface ComposePort {
  target?: number;
  published?: string | number;
  protocol?: 'tcp' | 'udp';
  mode?: 'host' | 'ingress';
  host_ip?: string;
  /** compose spec allows naming a port; unport uses it for the subdomain */
  name?: string;
}

export interface XUnport {
  /** explicit hostname, overrides all naming rules */
  host?: string;
  /** which container port is "the" web port */
  port?: number;
  protocol?: 'http' | 'https' | 'h2c' | 'tcp' | 'udp' | 'skip';
  /** pin a host port instead of letting unport choose */
  tcp_port?: number;
  /** mark this service as the project's reverse proxy (DESIGN.md §4.10) */
  gateway?: boolean;
  /** force the dev-server host guard on (true) or off (false). Dev servers
   *  (Vite/webpack/…) reject unknown Host headers; when on, unport routes the
   *  service so it sees a loopback/IP host it trusts. Auto-detected by port
   *  otherwise (DESIGN.md §4.12). */
  devServer?: boolean;
  /** name of the connection variable `unport env` should emit for this service */
  env?: string;
  headers?: Record<string, string>;
}

export interface ComposeService {
  image?: string;
  container_name?: string;
  ports?: ComposePort[];
  expose?: Array<string | number>;
  environment?: Record<string, string | null>;
  network_mode?: string;
  networks?: Record<string, unknown> | string[];
  restart?: string;
  profiles?: string[];
  healthcheck?: unknown;
  depends_on?: Record<string, { condition?: string }> | string[];
  deploy?: { replicas?: number };
  volumes?: Array<{ source?: string; target?: string } | string>;
  'x-unport'?: XUnport;
}

export interface ComposeProject {
  name: string;
  /** top-level extension: project-wide unport settings, checked into the repo */
  'x-unport'?: { name?: string };
  services: Record<string, ComposeService>;
  networks?: Record<string, { internal?: boolean } | null>;
  volumes?: Record<string, unknown>;
}

/** Normalized view of one published port, after compose resolution. */
export interface PortSpec {
  service: string;
  target: number;
  published: number | undefined;
  protocol: 'tcp' | 'udp';
  hostIp: string | undefined;
  name: string | undefined;
}

export function servicePorts(name: string, svc: ComposeService): PortSpec[] {
  const out: PortSpec[] = [];
  for (const p of svc.ports ?? []) {
    if (p.target === undefined) continue;
    const pub =
      p.published === undefined || p.published === ''
        ? undefined
        : Number.parseInt(String(p.published), 10);
    out.push({
      service: name,
      target: p.target,
      published: Number.isFinite(pub) ? (pub as number) : undefined,
      protocol: p.protocol === 'udp' ? 'udp' : 'tcp',
      hostIp: p.host_ip,
      name: p.name,
    });
  }
  return out;
}
