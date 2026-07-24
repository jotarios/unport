/** `unport url [service]` — print one address, nothing else.
 *
 *  This is a scripting primitive before it is a UI:
 *
 *      curl $(unport url api)/health
 *
 *  So stdout carries the bare address and nothing decorative — no colour, no
 *  label, no trailing hint. Diagnostics go to stderr, where command
 *  substitution will not swallow them, and ambiguity is an error rather than a
 *  guess: silently picking one of two ports would produce a script that works
 *  until it quietly doesn't. */

import { resolveProject } from '../compose/resolve.ts';
import { readEnvVar, resolveLabel } from '../core/label.ts';
import { buildPlan, type Plan, type Route } from '../core/plan.ts';
import { isHostPortFree } from '../core/ports.ts';
import { liveServices, selfAwareProbe } from '../core/routes.ts';
import { dim, red } from '../util/fmt.ts';
import { baseComposeFiles } from './link.ts';

export interface UrlOptions {
  dir: string;
  tld: string;
  /** service name, or `label/service` to look across projects */
  target?: string;
  port?: number;
  all?: boolean;
  files?: string[];
  profiles?: string[];
}

const err = (s: string) => process.stderr.write(`${s}\n`);
const emit = (s: string) => process.stdout.write(`${s}\n`);

export async function urlCommand(opts: UrlOptions): Promise<number> {
  return opts.target?.includes('/')
    ? fromLiveState(opts, opts.target)
    : fromProject(opts);
}

/** `label/service` — resolve against what is actually running, machine-wide. */
async function fromLiveState(opts: UrlOptions, target: string): Promise<number> {
  const [label, service] = target.split('/', 2);
  const services = await liveServices();
  const matches = services.filter(
    (s) => (s.label === label || s.project === label) && s.service === service,
  );

  if (matches.length === 0) {
    err(`${red('not found')} ${target}`);
    const known = [...new Set(services.map((s) => `${s.label}/${s.service}`))].sort();
    if (known.length) err(dim(`running: ${known.join(', ')}`));
    else err(dim('nothing is linked and running — try `unport ls`'));
    return 1;
  }

  const endpoints = matches.flatMap((m) => m.endpoints);
  return emitEndpoints(
    endpoints.map((e) => ({
      address: e.kind === 'http' ? `https://${e.address}` : e.address,
      port: e.containerPort,
    })),
    opts,
    target,
  );
}

/** Default: resolve within the project in `dir`, so `url` agrees with `link`
 *  whether or not anything is running yet. */
async function fromProject(opts: UrlOptions): Promise<number> {
  const project = await resolveProject({
    dir: opts.dir,
    files: await baseComposeFiles(opts.dir, opts.files),
    ...(opts.profiles ? { profiles: opts.profiles } : {}),
  });

  const label = resolveLabel({
    flag: undefined,
    env: await readEnvVar(opts.dir, 'UNPORT_NAME'),
    composeFile: project['x-unport']?.name,
    projectName: project.name,
  });

  const plan = await buildPlan(project, {
    tld: opts.tld,
    label: label.label,
    probe: await selfAwareProbe(project.name, isHostPortFree),
  });

  const routed = plan.routes.filter((r) => r.kind === 'http' || r.kind === 'tcp');

  if (opts.target) {
    const mine = routed.filter((r) => r.service === opts.target);
    if (mine.length === 0) return notRouted(plan, opts.target);
    return emitEndpoints(mine.map(addressOf), opts, opts.target);
  }

  if (opts.all) return emitEndpoints(routed.map(addressOf), opts, undefined);

  // No service named: only unambiguous when the project has exactly one URL.
  const http = plan.routes.filter((r) => r.kind === 'http');
  if (http.length === 1) return emitEndpoints(http.map(addressOf), opts, undefined);

  if (http.length === 0) {
    err(`${red('no HTTP service')} in ${plan.label}`);
    err(dim('`unport plan` shows what unport would route'));
    return 1;
  }
  const distinct = new Set(http.map((r) => r.service)).size;
  err(
    `${red('ambiguous')} — ${plan.label} has ${http.length} HTTP address${http.length === 1 ? '' : 'es'}` +
      ` across ${distinct} service${distinct === 1 ? '' : 's'}:`,
  );
  for (const r of http) if (r.kind === 'http') err(dim(`  ${r.service}  https://${r.host}`));
  err(dim('name one, or use --all'));
  return 1;
}

function addressOf(r: Route): { address: string; port: number } {
  if (r.kind === 'http') return { address: `https://${r.host}`, port: r.containerPort };
  if (r.kind === 'tcp') return { address: `127.0.0.1:${r.alloc.port}`, port: r.containerPort };
  return { address: '', port: 0 };
}

export interface Endpoint {
  address: string;
  port: number;
}

export type Selection =
  | { ok: true; addresses: string[] }
  | { ok: false; reason: 'none' | 'no-such-port' | 'ambiguous'; candidates: Endpoint[] };

/** Pure: pick the address(es) a caller asked for, or say why we cannot.
 *
 *  Ambiguity is never resolved by guessing — a service with two ports has two
 *  addresses, and picking one would bind the caller's script to whichever
 *  happened to sort first. */
export function selectAddresses(
  found: readonly Endpoint[],
  opts: { port?: number | undefined; all?: boolean | undefined },
): Selection {
  const present = found.filter((f) => f.address);
  if (present.length === 0) return { ok: false, reason: 'none', candidates: [] };

  const list =
    opts.port === undefined ? present : present.filter((f) => f.port === opts.port);

  if (list.length === 0) {
    return { ok: false, reason: 'no-such-port', candidates: present };
  }
  if (opts.all) return { ok: true, addresses: list.map((f) => f.address) };
  if (list.length > 1) return { ok: false, reason: 'ambiguous', candidates: list };
  return { ok: true, addresses: [list[0]!.address] };
}

function emitEndpoints(
  found: Array<{ address: string; port: number }>,
  opts: UrlOptions,
  target: string | undefined,
): number {
  const sel = selectAddresses(found, { port: opts.port, all: opts.all });

  if (sel.ok) {
    for (const a of sel.addresses) emit(a);
    return 0;
  }

  const who = target ? ` for ${target}` : '';
  if (sel.reason === 'none') {
    err(`${red('no address')}${who}`);
  } else if (sel.reason === 'no-such-port') {
    err(`${red('no endpoint')} on container port ${opts.port}${who}`);
    for (const f of sel.candidates) err(dim(`  :${f.port}  ${f.address}`));
  } else {
    err(`${red('ambiguous')} — ${target ?? 'service'} has ${sel.candidates.length} addresses:`);
    for (const f of sel.candidates) err(dim(`  --port ${f.port}  ${f.address}`));
    err(dim('pick one with --port, or list them all with --all'));
  }
  return 1;
}

function notRouted(plan: Plan, target: string): number {
  const routable = plan.routes.map((r) => r.service);
  if (plan.internal.includes(target)) {
    err(`${red('not routed')} — "${target}" publishes no ports, so it stays internal`);
    err(dim('reachable from other containers as `' + target + '`; route it with x-unport'));
    return 1;
  }
  err(`${red('unknown service')} "${target}" in ${plan.label}`);
  const known = [...new Set(routable)].sort();
  if (known.length) err(dim(`routed: ${known.join(', ')}`));
  return 1;
}
