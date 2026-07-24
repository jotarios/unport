/** Read the live routing table back out of Docker.
 *
 *  Docker labels are the source of truth, not unport's own state file (§4.8).
 *  Containers get killed outside unport, projects get torn down, machines
 *  sleep — anything cached locally drifts. Asking Docker means `ls` reflects
 *  what is actually running. */

import { execFile } from 'node:child_process';
import { realpath } from 'node:fs/promises';
import path from 'node:path';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface LiveEndpoint {
  kind: 'http' | 'tcp';
  /** hostname for http, `127.0.0.1:port` for tcp */
  address: string;
  containerPort: number;
  wire?: string;
}

export interface LiveService {
  container: string;
  /** compose project identity */
  project: string;
  /** hostname label (may differ from project when --name was used) */
  label: string;
  service: string;
  /** running | exited | created | restarting | paused | dead */
  state: string;
  /** healthy | unhealthy | starting, when a healthcheck is defined */
  health: string | undefined;
  /** exit code when the container has stopped */
  exitCode: number | undefined;
  endpoints: LiveEndpoint[];
}

interface Inspected {
  Name: string;
  Config: { Labels: Record<string, string> | null };
  State: { Status: string; ExitCode: number; Health?: { Status: string } };
}

/** Turn one container's labels into endpoints. Split out for testability. */
export function endpointsFromLabels(labels: Record<string, string>): LiveEndpoint[] {
  const out: LiveEndpoint[] = [];

  for (const [k, v] of Object.entries(labels)) {
    const http = /^unport\.host\.(.+)$/.exec(k);
    if (http) {
      const port = labels[`unport.port.${http[1]}`];
      out.push({ kind: 'http', address: v, containerPort: Number(port ?? 0) });
      continue;
    }
    const tcp = /^unport\.tcp\.(\d+)$/.exec(k);
    if (tcp) {
      const cp = Number(tcp[1]);
      const endpoint: LiveEndpoint = { kind: 'tcp', address: v, containerPort: cp };
      const wire = labels[`unport.wire.${cp}`];
      if (wire) endpoint.wire = wire;
      out.push(endpoint);
    }
  }

  return out.sort((a, b) => a.kind.localeCompare(b.kind) || a.address.localeCompare(b.address));
}

export async function liveServices(): Promise<LiveService[]> {
  let ids: string[];
  try {
    const { stdout } = await run('docker', [
      'ps', '-a', '--filter', 'label=unport.enable=true', '--format', '{{.ID}}',
    ]);
    ids = stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
  if (ids.length === 0) return [];

  const { stdout } = await run('docker', ['inspect', '--format', '{{json .}}', ...ids], {
    maxBuffer: 32 * 1024 * 1024,
  });

  const services: LiveService[] = [];
  for (const line of stdout.split('\n').filter(Boolean)) {
    const c = JSON.parse(line) as Inspected;
    const labels = c.Config.Labels ?? {};
    if (labels['unport.enable'] !== 'true') continue;

    const stopped = c.State.Status === 'exited';

    services.push({
      container: c.Name.replace(/^\//, ''),
      project: labels['unport.project'] ?? '?',
      label: labels['unport.label'] ?? labels['unport.project'] ?? '?',
      service: labels['unport.service'] ?? '?',
      state: c.State.Status,
      health: c.State.Health?.Status,
      // Exit code is reported as fact, not interpreted. A one-shot migrator
      // that finished and a database someone stopped both exit 0, and nothing
      // observable here distinguishes them — so `ls` does not guess. Exit 0 is
      // shown neutrally rather than as a failure, which is what §4.8 actually
      // requires: no phantom errors, and no invented success either.
      exitCode: stopped ? c.State.ExitCode : undefined,
      endpoints: endpointsFromLabels(labels),
    });
  }

  return services.sort(
    (a, b) => a.label.localeCompare(b.label) || a.service.localeCompare(b.service),
  );
}

/** Which compose projects have containers that were started from `dir`.
 *
 *  `down` needs this because the project name is derived, not stored: rename
 *  the directory, or change COMPOSE_PROJECT_NAME, and compose starts computing
 *  a different name — at which point `docker compose down` cheerfully tears
 *  down a project that has nothing in it and reports success while the real
 *  containers keep running. Compose stamps the originating directory on every
 *  container, so the truth is recoverable. Stopped containers count: `down`
 *  removes those too. */
export async function composeProjectsInDir(dir: string): Promise<string[]> {
  let real = path.resolve(dir);
  try {
    real = await realpath(real);
  } catch {
    /* the directory is what the caller says it is */
  }
  try {
    const { stdout } = await run('docker', [
      'ps', '-a', '--format',
      '{{.Label "com.docker.compose.project"}}|{{.Label "com.docker.compose.project.working_dir"}}',
    ]);
    const found = new Set<string>();
    for (const line of stdout.split('\n')) {
      const [project = '', workdir = ''] = line.split('|');
      if (!project || !workdir) continue;
      if (path.resolve(workdir) === real) found.add(project);
    }
    return [...found].sort();
  } catch {
    return [];
  }
}

/** Containers belonging to a compose project, running or not. */
export async function containersInProject(project: string): Promise<string[]> {
  try {
    const { stdout } = await run('docker', [
      'ps', '-a', '--filter', `label=com.docker.compose.project=${project}`, '--format', '{{.Names}}',
    ]);
    return stdout.split('\n').filter(Boolean);
  } catch {
    return [];
  }
}

export interface Collision {
  address: string;
  owners: string[];
}

/** Two projects claiming the same hostname. Only detectable here, because only
 *  here do we see every project at once. */
export function findCollisions(services: readonly LiveService[]): Collision[] {
  const byAddress = new Map<string, Set<string>>();
  for (const s of services) {
    for (const e of s.endpoints) {
      if (e.kind !== 'http') continue;
      // Key by COMPOSE PROJECT, not by label. The label is the thing that
      // collides — two projects both linked with `--name shop` produce
      // identical `shop/api` keys and the clash cancels itself out. The compose
      // project identity is what actually distinguishes them.
      const owners = byAddress.get(e.address) ?? new Set<string>();
      owners.add(`${s.project}/${s.service}`);
      byAddress.set(e.address, owners);
    }
  }
  return [...byAddress]
    .filter(([, owners]) => owners.size > 1)
    .map(([address, owners]) => ({ address, owners: [...owners].sort() }));
}

/** A port probe that does not mistake this project's own running containers for
 *  a conflict.
 *
 *  Re-linking a project that is already up would otherwise displace every port
 *  it currently publishes: the allocator asks "is 5433 free?", sees the
 *  project's own postgres holding it, and moves to a hashed port. Same class of
 *  mistake as reporting unport's own edge as a port conflict. */
export async function selfAwareProbe(
  composeProject: string,
  fallback: (port: number) => Promise<boolean>,
): Promise<(port: number) => Promise<boolean>> {
  const { hostPortHolders } = await import('./edge.ts');
  const holders = await hostPortHolders();
  return async (port: number) => {
    const h = holders.get(port);
    if (h?.project === composeProject) return true; // ours already; reclaiming is fine
    return fallback(port);
  };
}
