/** Host port allocation for TCP services (DESIGN.md §4.5).
 *
 *  PRESERVE FIRST. If the compose file publishes 5433 and 5433 is free, unport
 *  keeps 5433. The developer chose that number and it lives in their README,
 *  their .env, and their saved GUI connection. Hashing is the collision-
 *  resolution path, not the default — unport should only intervene where there
 *  is an actual conflict, which is the entire premise of the tool.
 *
 *  Allocation happens at TRANSFORM time, before containers start, because
 *  self-advertising services (Kafka et al, §4.4) need the final port injected
 *  into their environment at boot. */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import net from 'node:net';
import { promisify } from 'node:util';

const run = promisify(execFile);

export interface PortRange {
  readonly from: number;
  readonly to: number;
}

export const DEFAULT_RANGE: PortRange = { from: 20000, to: 30000 };

export type PortProbe = (port: number) => Promise<boolean>;

const bindResult = (port: number): Promise<string | undefined> =>
  new Promise((resolve) => {
    const srv = net.createServer();
    srv.once('error', (e) => resolve((e as NodeJS.ErrnoException).code ?? 'EUNKNOWN'));
    srv.once('listening', () => srv.close(() => resolve(undefined)));
    srv.listen(port, '127.0.0.1');
  });

/** Something is listening on this port right now, per lsof. */
async function hasListener(port: number): Promise<boolean> {
  try {
    await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-t']);
    return true; // lsof exits 0 only when it found something
  } catch {
    return false;
  }
}

/** True when nothing on the host is listening on `port`.
 *
 *  A failed bind is NOT the same as an occupied port. Unprivileged processes
 *  cannot bind below 1024 on macOS and Linux — they get EACCES — but Docker
 *  publishes those ports through a privileged helper and binds them fine.
 *  Treating EACCES as "busy" would needlessly displace every privileged port a
 *  project publishes (mailu alone publishes 25, 110, 143, 465, 587, 993, 995)
 *  and would make the port 80/443 preflight fail on every macOS machine. */
export const isHostPortFree: PortProbe = async (port) => {
  const code = await bindResult(port);
  if (code === undefined) return true;
  if (code === 'EADDRINUSE') return false;
  // EACCES and friends: we cannot answer by binding, so ask what is listening.
  return !(await hasListener(port));
};

/** Deterministic fallback port: same project+service+port yields the same
 *  number on every machine, so generated .env files stay portable. */
export function hashPort(
  project: string,
  service: string,
  containerPort: number,
  range: PortRange = DEFAULT_RANGE,
): number {
  const h = createHash('sha256').update(`${project}/${service}/${containerPort}`).digest();
  return range.from + (h.readUInt32BE(0) % (range.to - range.from));
}

export type AllocationReason = 'pinned' | 'preserved' | 'collision-hashed';

export interface Allocation {
  port: number;
  reason: AllocationReason;
  /** the port the compose file originally asked for, when it differs */
  displaced?: number;
}

export interface AllocationRequest {
  project: string;
  service: string;
  containerPort: number;
  /** the host port the compose file published, if any */
  preferred?: number;
  /** x-unport.tcp_port — an explicit pin the user asked for */
  pinned?: number;
}

export async function allocate(
  req: AllocationRequest,
  taken: Set<number>,
  probe: PortProbe = isHostPortFree,
  range: PortRange = DEFAULT_RANGE,
): Promise<Allocation> {
  const free = async (p: number) => !taken.has(p) && (await probe(p));

  if (req.pinned !== undefined) {
    taken.add(req.pinned);
    return { port: req.pinned, reason: 'pinned' };
  }

  if (req.preferred !== undefined && (await free(req.preferred))) {
    taken.add(req.preferred);
    return { port: req.preferred, reason: 'preserved' };
  }

  const span = range.to - range.from;
  const start = hashPort(req.project, req.service, req.containerPort, range);
  for (let i = 0; i < span; i++) {
    const p = range.from + ((start - range.from + i) % span);
    if (await free(p)) {
      taken.add(p);
      const alloc: Allocation = { port: p, reason: 'collision-hashed' };
      if (req.preferred !== undefined) alloc.displaced = req.preferred;
      return alloc;
    }
  }
  throw new Error(`no free host port in range ${range.from}-${range.to}`);
}
