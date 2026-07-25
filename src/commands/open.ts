/** `unport open [service]` — open a routed service in the browser.
 *
 *  The launching is trivial; the value is refusing to launch when the tab would
 *  fail. A browser that shows DNS_PROBE_FINISHED_NXDOMAIN tells the user
 *  nothing about which of the four moving parts is missing, and unport gets the
 *  blame. So every reason the page could fail is checked first, and reported
 *  with the command that fixes it. */

import { execFile } from 'node:child_process';
import dns from 'node:dns/promises';
import { promisify } from 'node:util';
import { projectContext } from '../core/context.ts';
import { blocks, describe, driftLines } from '../core/drift.ts';
import { detectEdgeConflicts } from '../core/conflicts.ts';
import { edgeStatus } from '../core/edge.ts';
import { liveServices } from '../core/routes.ts';
import { readState } from '../core/state.ts';
import { cyan, dim, green, red, yellow } from '../util/fmt.ts';
import { err } from '../util/io.ts';
import { overrideProbe } from '../core/override.ts';
import { baseComposeFiles } from './compose-files.ts';

const run = promisify(execFile);

export interface OpenOptions {
  dir: string;
  tld: string;
  target?: string;
  print?: boolean;
  force?: boolean;
  files?: string[];
  profiles?: string[];
}

export async function openCommand(opts: OpenOptions): Promise<number> {
  const { plan, drift } = await projectContext(
    { dir: opts.dir, tld: opts.tld, files: opts.files, profiles: opts.profiles },
    baseComposeFiles,
    overrideProbe,
  );

  const http = plan.routes.filter((r) => r.kind === 'http');

  let chosen = http;
  if (opts.target) {
    chosen = http.filter((r) => r.service === opts.target);
    if (chosen.length === 0) {
      // A TCP service has an address but not one a browser can use — saying so
      // is more useful than "not found".
      const tcp = plan.routes.find((r) => r.kind === 'tcp' && r.service === opts.target);
      if (tcp) {
        err(`${red('not a web service')} — "${opts.target}" speaks ${tcp.kind === 'tcp' ? tcp.wire : '?'}`);
        err(dim(`address:      unport url ${opts.target}`));
        err(dim(`connection:   unport env ${opts.target}`));
        return 1;
      }
      if (plan.internal.includes(opts.target)) {
        err(`${red('not routed')} — "${opts.target}" publishes no ports, so it stays internal`);
        return 1;
      }
      err(`${red('unknown service')} "${opts.target}" in ${plan.label}`);
      const known = http.flatMap((r) => (r.kind === 'http' ? [r.service] : []));
      if (known.length) err(dim(`web services: ${[...new Set(known)].sort().join(', ')}`));
      return 1;
    }
  }

  if (chosen.length === 0) {
    err(`${red('no web service')} in ${plan.label}`);
    err(dim('`unport plan` shows what unport would route'));
    return 1;
  }
  if (chosen.length > 1) {
    err(`${red('ambiguous')} — ${chosen.length} addresses:`);
    for (const r of chosen) if (r.kind === 'http') err(dim(`  ${r.service}  https://${r.host}`));
    err(dim('name one'));
    return 1;
  }

  const route = chosen[0]!;
  const host = route.kind === 'http' ? route.host : '';
  const url = `https://${host}`;

  if (opts.print) {
    process.stdout.write(`${url}\n`);
    return 0;
  }

  // Drift is a first-class reason not to open: it is precisely how you end up
  // with a tab pointed at a hostname no container answers on, which is the
  // failure this command exists to prevent (§4.11). Only the drift that makes
  // the address wrong *now* blocks; a merely stale file is reported and opened.
  for (const line of driftLines(drift.filter((d) => !blocks(d)))) err(line);

  const problems = [
    ...drift.filter(blocks).map((d) => {
      const { message, fix } = describe(d);
      return { what: message, fix };
    }),
    ...(await diagnose(host, route.service, plan.label)),
  ];
  if (problems.length > 0 && !opts.force) {
    err(`${red('not opening')} ${url} — it would fail:`);
    for (const p of problems) {
      err(`  ${yellow('!')} ${p.what}`);
      err(`      ${dim(p.fix)}`);
    }
    err(dim('--force opens it anyway'));
    return 1;
  }

  // A browser is exactly the client that prefers IPv6 and reuses connections,
  // so if another proxy is squatting the loopback edge port, this launch is how
  // the user lands on its page. Warn before opening — advisory, not blocking,
  // because unport's own address is correct and works.
  for (const c of await detectEdgeConflicts({ tld: opts.tld })) {
    err(`${yellow('!')} ${c.who} also answers on ${c.address.includes(':') ? `[${c.address}]` : c.address}:${c.port}`);
    err(`   ${dim(`if this tab shows the wrong page, ${c.fix}`)}`);
  }

  try {
    await launch(url);
    process.stderr.write(`${green('opening')} ${cyan(url)}\n`);
    return 0;
  } catch (e) {
    err(`${red('could not open a browser')} — ${(e as Error).message}`);
    process.stdout.write(`${url}\n`);
    return 1;
  }
}

interface Problem {
  what: string;
  fix: string;
}

/** Everything between the browser and the container, checked in the order the
 *  request will hit them. */
async function diagnose(host: string, service: string, label: string): Promise<Problem[]> {
  const problems: Problem[] = [];

  const state = await readState();
  if (!state) {
    problems.push({ what: 'unport is not set up on this machine', fix: 'unport init' });
    return problems; // everything below depends on it
  }

  // 1. Does the name resolve for ordinary clients? This is the check that
  //    catches a missing /etc/resolver file, which is invisible until you try.
  try {
    await dns.lookup(host);
  } catch {
    problems.push({
      what: `${host} does not resolve`,
      fix: state.resolver
        ? `the resolver is installed but not answering — try \`unport doctor\``
        : `sudo sh -c "mkdir -p /etc/resolver && printf 'nameserver 127.0.0.1\\nport ${state.dnsPort}\\n' > /etc/resolver/${state.tld}"`,
    });
  }

  // 2. Will the browser trust the certificate?
  if (!state.caTrusted) {
    problems.push({
      what: 'the local CA is not trusted, so the browser will warn',
      fix: 'unport ca trust   (or re-run `unport init`)',
    });
  }

  // 3. Is anything listening?
  const edge = await edgeStatus();
  if (edge.length === 0 || !edge.every((c) => c.state === 'running')) {
    problems.push({ what: 'the edge is not running', fix: 'unport edge start' });
  }

  // 4. Is the container up? Routing to a stopped container is a 502.
  const live = await liveServices();
  const mine = live.find((s) => s.label === label && s.service === service);
  if (!mine) {
    problems.push({ what: `${service} is not running`, fix: 'docker compose up -d' });
  } else if (mine.state !== 'running') {
    problems.push({ what: `${service} is ${mine.state}`, fix: 'docker compose up -d' });
  } else if (mine.health === 'unhealthy') {
    problems.push({ what: `${service} is unhealthy`, fix: `docker compose logs ${service}` });
  }

  return problems;
}

async function launch(url: string): Promise<void> {
  if (process.platform === 'darwin') {
    await run('open', [url]);
    return;
  }
  if (process.platform === 'win32') {
    await run('cmd', ['/c', 'start', '', url]);
    return;
  }
  await run('xdg-open', [url]);
}

export const _internal = { diagnose };
