/** Resolve a project directory into the plan every read-only command needs.
 *
 *  `url`, `env` and `open` all want the same four steps — base compose files,
 *  label resolution, a self-aware port probe, then a plan — and getting any of
 *  them subtly different between commands is how they start disagreeing about
 *  what a service's address is. */

import { resolveProject } from '../compose/resolve.ts';
import type { ComposeProject } from '../compose/types.ts';
import { readEnvVar, resolveLabel } from './label.ts';
import { buildPlan, type Plan } from './plan.ts';
import { isHostPortFree } from './ports.ts';
import { selfAwareProbe } from './routes.ts';

export interface ContextOptions {
  dir: string;
  tld: string;
  files?: string[] | undefined;
  profiles?: string[] | undefined;
  name?: string | undefined;
  noCache?: boolean | undefined;
}

export interface ProjectContext {
  project: ComposeProject;
  plan: Plan;
}

/** Injected so this module does not import the commands layer. */
export type BaseFileResolver = (dir: string, explicit?: string[]) => Promise<string[]>;

export async function projectContext(
  opts: ContextOptions,
  baseFiles: BaseFileResolver,
): Promise<ProjectContext> {
  const project = await resolveProject({
    dir: opts.dir,
    files: await baseFiles(opts.dir, opts.files),
    ...(opts.profiles ? { profiles: opts.profiles } : {}),
    ...(opts.noCache ? { noCache: true } : {}),
  });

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

  return { project, plan };
}
