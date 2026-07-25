/** `unport plan` — read-only. Prints what unport would do to a compose project.
 *  First command anyone should run on an existing repo (DESIGN.md §5). */

import { listProfiles, resolveProject } from '../compose/resolve.ts';
import { overrideProbe } from '../core/override.ts';
import { baseComposeFiles } from './compose-files.ts';
import { detectDrift } from '../core/context.ts';
import { describe, type Drift } from '../core/drift.ts';
import { isHostPortFree } from '../core/ports.ts';
import { selfAwareProbe } from '../core/routes.ts';
import { readEnvVar, resolveLabel } from '../core/label.ts';
import { buildPlan, type Plan } from '../core/plan.ts';
import { bold, cyan, dim, green, pad, red, yellow } from '../util/fmt.ts';
import { out } from '../util/io.ts';

export interface PlanCommandOptions {
  dir: string;
  tld: string;
  files?: string[];
  profiles?: string[];
  json?: boolean;
  noCache?: boolean;
  name?: string;
}

export async function planCommand(opts: PlanCommandOptions): Promise<number> {
  const resolveOpts: Parameters<typeof resolveProject>[0] = {
    dir: opts.dir,
    files: await baseComposeFiles(opts.dir, opts.files),
  };
  if (opts.profiles) resolveOpts.profiles = opts.profiles;
  if (opts.noCache) resolveOpts.noCache = opts.noCache;

  const project = await resolveProject(resolveOpts);

  // A project can resolve to zero services when every one of them is behind a
  // profile — Hoppscotch does exactly this. "nothing here" is true but useless.
  if (Object.keys(project.services).length === 0) {
    const profiles = await listProfiles(resolveOpts);
    process.stderr.write(
      `${yellow('no services')} resolved in ${opts.dir}\n` +
        (profiles.length
          ? `${dim('every service in this project is behind a profile. Available:')}\n` +
            profiles.map((p) => `  --profile ${p}`).join('\n') +
            `\n${dim('example:')} unport plan --profile ${profiles[0]}\n`
          : `${dim('the compose file declares no services.')}\n`),
    );
    return 1;
  }

  const label = resolveLabel({
    flag: opts.name,
    env: await readEnvVar(opts.dir, 'UNPORT_NAME'),
    composeFile: project['x-unport']?.name,
    projectName: project.name,
  });
  const plan = await buildPlan(project, {
    tld: opts.tld,
    label: label.label,
    probe: await selfAwareProbe(project.name, isHostPortFree),
  });

  const drift = await detectDrift({
    dir: opts.dir,
    files: resolveOpts.files ?? [],
    project,
    plan,
    override: overrideProbe,
  });

  if (opts.json) {
    process.stdout.write(`${JSON.stringify({ ...plan, drift }, null, 2)}\n`);
    return plan.warnings.some((w) => w.level === 'error') ? 1 : 0;
  }

  render(plan, Object.keys(project.services).length, label.source, drift);
  return plan.warnings.some((w) => w.level === 'error') ? 1 : 0;
}

function render(plan: Plan, serviceCount: number, labelSource: string, drift: readonly Drift[]): void {
  out();
  out(`${bold('unport plan')} · ${cyan(plan.label)}`);
  const via = plan.label === plan.project ? '' : `   label from ${labelSource} (project: ${plan.project})`;
  out(dim(`tld .${plan.tld}   bind 127.0.0.1   edge :80 :443   ${serviceCount} services${via}`));
  out();

  // Before the plan, not after it: everything below describes what unport
  // WOULD do, and drift is the news that it is not what is currently deployed.
  // Reading the routes first and the caveat last gets the order backwards.
  if (drift.length > 0) {
    out(`${bold('DRIFT')} ${dim('— what is deployed is not this plan')}`);
    for (const d of drift) {
      const { message, fix } = describe(d);
      out(`  ${yellow('!')} ${message}`);
      out(`      ${dim(fix)}`);
    }
    out();
  }

  if (plan.gateway) {
    out(bold('GATEWAY') + dim('  — project ships its own reverse proxy'));
    const g = plan.gateway;
    out(`  ${pad(g.service, 20)} ${dim(g.image)}`);
    for (const s of g.signals) out(`  ${dim('·')} ${dim(s)}`);
    out();
  }

  const http = plan.routes.filter((r) => r.kind === 'http');
  const tcp = plan.routes.filter((r) => r.kind === 'tcp');
  const udp = plan.routes.filter((r) => r.kind === 'udp');

  out(`${bold('HTTP ROUTES')} (${http.length})`);
  for (const r of http) {
    if (r.kind !== 'http') continue;
    const was = r.published !== undefined ? `was :${r.published}` : 'internal';
    const twin = r.tlsTwin ? dim(` +${r.tlsTwin} tls`) : '';
    const guess = r.guessed ? yellow(' ?') : '';
    out(`  ${pad(r.service, 20)} ${dim(`:${pad(String(r.containerPort), 6)} ${pad(was, 12)}`)} → ${green(`https://${r.host}`)}${twin}${guess}`);
  }

  if (tcp.length) {
    out();
    out(`${bold('TCP FORWARDS')} (${tcp.length})`);
    for (const r of tcp) {
      if (r.kind !== 'tcp') continue;
      const tag =
        r.alloc.reason === 'preserved' ? green('kept')
        : r.alloc.reason === 'pinned' ? cyan('pinned')
        : yellow('moved');
      out(`  ${pad(r.service, 20)} ${dim(`:${pad(String(r.containerPort), 6)}`)} → ${cyan(`127.0.0.1:${r.alloc.port}`)} ${tag} ${dim(`(${r.wire})`)}`);
    }
  }

  const ranges = plan.routes.filter((r) => r.kind === 'range');
  if (udp.length || ranges.length) {
    out();
    out(`${bold('LEFT PUBLISHED')} (${udp.length + ranges.length}) ${dim('— cannot be given a hostname')}`);
    for (const r of ranges) {
      if (r.kind !== 'range') continue;
      out(`  ${pad(r.service, 20)} ${dim(`:${r.from}-${r.to}`)} ${dim(`(${r.to - r.from + 1} ports)`)}`);
    }
    for (const r of udp) {
      if (r.kind !== 'udp') continue;
      out(`  ${pad(r.service, 20)} ${dim(`:${r.containerPort}/udp`)}`);
    }
  }

  out();
  out(`${bold('INTERNAL')} (${plan.internal.length}) ${dim('— no published ports, untouched')}`);
  for (let i = 0; i < plan.internal.length; i += 4) {
    out(`  ${plan.internal.slice(i, i + 4).map((s) => pad(s, 20)).join(' ').trimEnd()}`);
  }

  if (plan.warnings.length) {
    out();
    out(`${bold('NOTES')} (${plan.warnings.length})`);
    for (const w of plan.warnings) {
      const mark = w.level === 'error' ? red('✗') : w.level === 'warn' ? yellow('!') : dim('·');
      const who = w.service ? `${w.service}: ` : '';
      out(`  ${mark} ${who}${w.message}`);
    }
  }
  out();
}
