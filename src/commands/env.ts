/** `unport env [service]` — connection variables for host-side tooling.
 *
 *  Output is meant to be consumed, not read:
 *
 *      eval $(unport env)
 *      unport env --format dotenv > .env.local
 */

import { projectContext } from '../core/context.ts';
import { driftLines } from '../core/drift.ts';
import { buildEnv, formatEnv, type EnvFormat, type EnvVar } from '../core/env.ts';
import { dim, red, yellow } from '../util/fmt.ts';
import { err } from '../util/io.ts';
import { overrideProbe } from '../core/override.ts';
import { baseComposeFiles } from './compose-files.ts';

export interface EnvCommandOptions {
  dir: string;
  tld: string;
  service?: string;
  format: EnvFormat;
  files?: string[];
  profiles?: string[];
}

export async function envCommand(opts: EnvCommandOptions): Promise<number> {
  const { project, plan, drift } = await projectContext(
    { dir: opts.dir, tld: opts.tld, files: opts.files, profiles: opts.profiles },
    baseComposeFiles,
    overrideProbe,
  );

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

  // Everything below goes to stderr so the notes cannot contaminate
  // `unport env --format dotenv > .env.local`.
  if (drift.length > 0) {
    err('');
    for (const line of driftLines(drift)) err(line);
  }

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
