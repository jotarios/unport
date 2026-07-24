/** `unport ls` — every routed service on the machine, across all projects.
 *
 *  The "what is running and where" command. Per-project tools already tell you
 *  about one project; the thing nobody can answer without this is what else is
 *  already claiming a name or a port. */

import { edgeStatus } from '../core/edge.ts';
import { findCollisions, liveServices, type LiveService } from '../core/routes.ts';
import { bold, cyan, dim, green, pad, red, yellow } from '../util/fmt.ts';

export interface LsOptions {
  json?: boolean;
  /** show stopped containers too */
  all?: boolean;
}

export async function lsCommand(opts: LsOptions): Promise<number> {
  const out = (s = '') => process.stdout.write(`${s}\n`);
  const all = await liveServices();
  const services = opts.all ? all : all.filter((s) => s.state === 'running');
  const collisions = findCollisions(all);

  if (opts.json) {
    out(JSON.stringify({ services, collisions }, null, 2));
    return collisions.length > 0 ? 1 : 0;
  }

  const edge = await edgeStatus();
  const edgeUp = edge.length > 0 && edge.every((c) => c.state === 'running');

  if (services.length === 0) {
    out();
    out(dim('  nothing linked is running'));
    out(dim('  in a project: unport link && docker compose up -d'));
    out();
    return 0;
  }

  const byLabel = new Map<string, LiveService[]>();
  for (const s of services) byLabel.set(s.label, [...(byLabel.get(s.label) ?? []), s]);

  out();
  out(
    `${bold('unport ls')} ${dim(`· ${byLabel.size} project${byLabel.size === 1 ? '' : 's'} · `)}` +
      (edgeUp ? dim('edge running') : red('edge NOT running — no URL will resolve')),
  );

  const width = Math.max(...services.map((s) => s.service.length), 8);

  for (const [label, group] of byLabel) {
    out();
    out(`${cyan(label)}`);
    for (const s of group) {
      const mark = statusMark(s);
      const addresses = s.endpoints.length
        ? s.endpoints.map(fmtEndpoint).join(dim('  ·  '))
        : dim('—');
      // When several compose projects share one label, the label alone cannot
      // tell the rows apart — name the compose project so the clash is legible.
      const from = s.project === label ? '' : dim(`  [${s.project}]`);
      out(`  ${mark} ${pad(s.service, width)}  ${addresses}${from}${statusNote(s)}`);
    }
  }

  if (collisions.length > 0) {
    out();
    out(`${bold('COLLISIONS')} (${collisions.length})`);
    for (const c of collisions) {
      out(`  ${red('✗')} ${c.address} ${dim('claimed by')} ${c.owners.join(dim(' and '))}`);
    }
    out(dim('  give one of them a different name: unport link --name <other>'));
  }

  out();
  return collisions.length > 0 ? 1 : 0;
}

function fmtEndpoint(e: { kind: string; address: string; wire?: string }): string {
  return e.kind === 'http'
    ? green(`https://${e.address}`)
    : `${cyan(e.address)}${e.wire ? dim(` (${e.wire})`) : ''}`;
}

function statusMark(s: LiveService): string {
  if (s.state === 'running') {
    if (s.health === 'unhealthy') return red('✗');
    if (s.health === 'starting') return yellow('~');
    return green('✓');
  }
  // A clean exit is not a failure — a finished one-shot and a stopped service
  // look identical from here, so neither gets an alarming mark.
  return s.exitCode === 0 ? dim('·') : red('✗');
}

function statusNote(s: LiveService): string {
  if (s.state === 'running') {
    return s.health && s.health !== 'healthy' ? dim(`  ${s.health}`) : '';
  }
  return dim(`  ${s.state}${s.exitCode !== undefined ? ` (${s.exitCode})` : ''}`);
}
