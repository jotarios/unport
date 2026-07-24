/** `unport connect <service>` — an ad-hoc TCP forward to a running service.
 *
 *  Hostname routing cannot reach a database (§4.5): psql, TablePlus and DataGrip
 *  send no Host header, and Postgres/MySQL/Redis do not start in TLS, so the
 *  edge has nothing to route on. unport's standing answer is to publish the TCP
 *  port straight to loopback — but when the port the developer asked for is
 *  already taken on this machine, it gets moved to an opaque high port, and now
 *  the `.env`, the README and the saved GUI connection all point at the wrong
 *  number.
 *
 *  `connect` restores the expected port: a plain host-side socket relay from the
 *  port you wanted to wherever unport actually published it, held open until
 *  Ctrl-C. No sidecar container and no dependency — the target is already on
 *  127.0.0.1, so this is just `net` piping two sockets together.
 *
 *  The port arithmetic (what to forward where, and when a forward is even
 *  needed) is pure and tested in isolation; only the relay itself does IO. */

import { execFile } from 'node:child_process';
import net from 'node:net';
import { promisify } from 'node:util';
import { projectContext } from '../core/context.ts';
import { driftLines } from '../core/drift.ts';
import type { Plan } from '../core/plan.ts';
import { liveServices } from '../core/routes.ts';
import { cyan, dim, green, red } from '../util/fmt.ts';
import { baseComposeFiles, overrideProbe } from './link.ts';

const run = promisify(execFile);
const err = (s: string): void => void process.stderr.write(`${s}\n`);
const emit = (s: string): void => void process.stdout.write(`${s}\n`);

export interface ConnectOptions {
  dir: string;
  tld: string;
  target?: string;
  /** local port to bind; defaults to the port the project originally asked for */
  port?: number;
  files?: string[];
  profiles?: string[];
}

export interface TcpEndpoint {
  containerPort: number;
  /** where unport actually publishes it on 127.0.0.1 right now */
  published: number;
  /** the host port the compose file asked for — equals `published` unless a
   *  collision forced a move */
  original: number;
  wire: string;
}

export type ForwardPlan =
  | { kind: 'forward'; listen: number; target: number; wire: string; restored: boolean }
  | { kind: 'already'; port: number; wire: string }
  | { kind: 'ambiguous'; endpoints: TcpEndpoint[] };

/** Decide what to forward where — pure, so the easy-to-get-subtly-wrong port
 *  logic is testable without opening a socket.
 *
 *  The default local port is the one the developer originally declared, because
 *  that is what their tooling is pinned to; `--port` overrides it. Forwarding a
 *  port onto the one already publishing it is a no-op the OS would reject with
 *  EADDRINUSE anyway, so that case is reported as "already reachable" instead. */
export function planForward(endpoints: TcpEndpoint[], opts: { port?: number }): ForwardPlan {
  if (endpoints.length > 1) return { kind: 'ambiguous', endpoints };
  const e = endpoints[0]!; // callers guarantee at least one
  const listen = opts.port ?? e.original;
  if (listen === e.published) return { kind: 'already', port: e.published, wire: e.wire };
  return {
    kind: 'forward',
    listen,
    target: e.published,
    wire: e.wire,
    // Only call it "restored" when we defaulted to the original AND unport had
    // in fact moved it — an explicit --port is the user's choice, not a rescue.
    restored: opts.port === undefined && e.original !== e.published,
  };
}

export async function connectCommand(opts: ConnectOptions): Promise<number> {
  if (!opts.target) {
    err(`${red('name a service')} — unport connect <service>`);
    err(dim('`unport ls` shows what is connectable'));
    return 1;
  }

  const { plan, drift } = await projectContext(
    { dir: opts.dir, tld: opts.tld, files: opts.files, profiles: opts.profiles },
    baseComposeFiles,
    overrideProbe,
  );
  for (const line of driftLines(drift)) err(line);

  const tcp = plan.routes.filter((r) => r.kind === 'tcp' && r.service === opts.target);
  if (tcp.length === 0) return notConnectable(plan, opts.target);

  const endpoints: TcpEndpoint[] = tcp.map((r) => ({
    containerPort: r.kind === 'tcp' ? r.containerPort : 0,
    published: r.kind === 'tcp' ? r.alloc.port : 0,
    original: r.kind === 'tcp' ? (r.alloc.displaced ?? r.alloc.port) : 0,
    wire: r.kind === 'tcp' ? r.wire : '',
  }));

  const fwd = planForward(endpoints, { port: opts.port });

  if (fwd.kind === 'ambiguous') {
    err(`${red('ambiguous')} — ${opts.target} exposes ${fwd.endpoints.length} TCP ports:`);
    for (const e of fwd.endpoints) {
      err(dim(`  container :${e.containerPort} (${e.wire})  →  127.0.0.1:${e.published}`));
    }
    err(dim(`reach one directly at the address above, or see them all with \`unport url ${opts.target} --all\``));
    return 1;
  }

  // A forward is only meaningful if the container is up and actually publishing;
  // otherwise the relay would connect straight to a refused port.
  const live = await liveServices();
  const running = live.find(
    (s) => s.label === plan.label && s.service === opts.target && s.state === 'running',
  );
  if (!running) {
    err(`${red(`${opts.target} is not running`)} — nothing is published to forward to`);
    err(dim('docker compose up -d'));
    return 1;
  }

  if (fwd.kind === 'already') {
    err(`${green('reachable')} — ${opts.target} (${fwd.wire}) is already at ${cyan(`127.0.0.1:${fwd.port}`)}`);
    emit(`127.0.0.1:${fwd.port}`);
    err(dim('no forward needed — pass --port <n> to also expose it on a different local port'));
    return 0;
  }

  return runForward(fwd, opts.target);
}

/** The relay. Resolves 0 on a clean Ctrl-C, 1 if the local port could not be
 *  bound. Everything in between is held open. */
function runForward(
  fwd: Extract<ForwardPlan, { kind: 'forward' }>,
  service: string,
): Promise<number> {
  return new Promise((resolve) => {
    const server = net.createServer((client) => {
      const upstream = net.connect(fwd.target, '127.0.0.1');
      const drop = (): void => {
        client.destroy();
        upstream.destroy();
      };
      client.on('error', drop);
      upstream.on('error', drop);
      client.pipe(upstream);
      upstream.pipe(client);
    });

    server.once('error', (e: NodeJS.ErrnoException) => {
      if (e.code === 'EADDRINUSE') {
        void whoHolds(fwd.listen).then((who) => {
          err(`${red(`cannot bind 127.0.0.1:${fwd.listen}`)}${who ? ` — held by "${who}"` : ' — already in use'}`);
          // The original port being busy is the very reason unport moved this
          // service off it, so say so rather than leaving the user to wonder.
          if (fwd.restored) err(dim(`that is almost certainly why unport moved ${fwd.wire} off ${fwd.listen}`));
          err(dim(`pick a free local port with --port <n> (the service is at 127.0.0.1:${fwd.target})`));
          resolve(1);
        });
        return;
      }
      err(`${red('forward failed')} — ${e.message}`);
      resolve(1);
    });

    server.listen(fwd.listen, '127.0.0.1', () => {
      const address = `127.0.0.1:${fwd.listen}`;
      const verb = fwd.restored ? green('restored') : green('forwarding');
      err(`${verb} ${service} (${fwd.wire}) ${cyan(address)} ${dim(`→ 127.0.0.1:${fwd.target}`)}`);
      emit(address); // stdout carries the bare address, for scripts
      err(dim('holding the forward open — Ctrl-C to stop'));
    });

    const shutdown = (): void => {
      server.close();
      err(`\n${dim('closed')}`);
      resolve(0);
    };
    process.once('SIGINT', shutdown);
    process.once('SIGTERM', shutdown);
  });
}

/** Who is listening on a host port — the difference between a useful error and
 *  a shrug. Best-effort: absence of an answer is not an error. */
async function whoHolds(port: number): Promise<string | undefined> {
  try {
    const { stdout } = await run('lsof', ['-nP', `-iTCP:${port}`, '-sTCP:LISTEN', '-F', 'cn']);
    return /^c(.+)$/m.exec(stdout)?.[1] ?? undefined;
  } catch {
    return undefined;
  }
}

/** Explain why a service cannot be connected to, and point at what can. */
function notConnectable(plan: Plan, target: string): number {
  const connectable = [
    ...new Set(plan.routes.flatMap((r) => (r.kind === 'tcp' ? [r.service] : []))),
  ].sort();

  if (plan.routes.some((r) => r.kind === 'http' && r.service === target)) {
    err(`${red('not a TCP service')} — "${target}" speaks HTTP`);
    err(dim(`open it:    unport open ${target}`));
    err(dim(`address:    unport url ${target}`));
    return 1;
  }
  if (plan.internal.includes(target)) {
    err(`${red('not routed')} — "${target}" publishes no ports, so it stays internal`);
    err(dim('other containers reach it by name; publish a port (or x-unport.tcp_port) to connect from the host'));
    return 1;
  }
  err(`${red('unknown service')} "${target}" in ${plan.label}`);
  if (connectable.length) err(dim(`connectable: ${connectable.join(', ')}`));
  else err(dim('this project has no TCP services — `unport plan` shows what it routes'));
  return 1;
}

export const _internal = { planForward, notConnectable };
