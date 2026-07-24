/** `unport env [service]` — connection variables for host-side tooling.
 *
 *  Output is meant to be consumed, not read:
 *
 *      eval $(unport env)
 *      unport env --format dotenv > .env.local
 */

import { resolveProject } from '../compose/resolve.ts';
import { buildEnv, formatEnv, type EnvFormat, type EnvVar } from '../core/env.ts';
import { readEnvVar, resolveLabel } from '../core/label.ts';
import { buildPlan } from '../core/plan.ts';
import { isHostPortFree } from '../core/ports.ts';
import { selfAwareProbe } from '../core/routes.ts';
import { dim, red, yellow } from '../util/fmt.ts';
import { baseComposeFiles } from './link.ts';

export interface EnvCommandOptions {
  dir: string;
  tld: string;
  service?: string;
  format: EnvFormat;
  files?: string[];
  profiles?: string[];
}

export async function envCommand(opts: EnvCommandOptions): Promise<number> {
  const err = (s: string) => process.stderr.write(`${s}\n`);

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

  let vars: EnvVar[] = buildEnv(project, plan);

  if (opts.service) {
    const mine = vars.filter((v) => v.service === opts.service);
    if (mine.length === 0) {
      err(`${red('nothing to emit')} for "${opts.service}"`);
      const known = [...new Set(vars.map((v) => v.service))].sort();
      err(dim(known.length ? `services with connections: ${known.join(', ')}` : 'this project has no routed services'));
      return 1;
    }
    vars = mine;
  }

  if (vars.length === 0) {
    err(`${red('no connections')} in ${plan.label}`);
    err(dim('`unport plan` shows what unport would route'));
    return 1;
  }

  process.stdout.write(formatEnv(vars, opts.format));

  // Renamed variables are reported on stderr so the caller notices without the
  // note contaminating a redirect into .env.local.
  const renamed = vars.filter((v) => v.preferred);
  if (renamed.length > 0) {
    err('');
    for (const v of renamed) {
      err(`${yellow('!')} ${v.preferred} is ambiguous — emitted as ${v.name} ${dim(`(${v.service})`)}`);
    }
    err(dim('nominate one with `x-unport: { env: ' + (renamed[0]?.preferred ?? 'VAR') + ' }`'));
  }
  return 0;
}
