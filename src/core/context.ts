/** Resolve a project directory into the plan every read-only command needs.
 *
 *  `url`, `env` and `open` all want the same steps — base compose files, label
 *  resolution, a self-aware port probe, then a plan — and getting any of them
 *  subtly different between commands is how they start disagreeing about what a
 *  service's address is.
 *
 *  Drift detection lives here for the same reason (§4.11). Every one of these
 *  commands hands the user an address they will act on, so every one of them
 *  has to know whether that address is still true. Doing it once means they
 *  cannot disagree about that either. */

import { stat } from 'node:fs/promises';
import path from 'node:path';
import { resolveProject } from '../compose/resolve.ts';
import type { ComposeProject } from '../compose/types.ts';
import { fileDrift, identityDrift, rank, routeDrift, type Drift } from './drift.ts';
import { readEnvVar, resolveLabel } from './label.ts';
import { buildPlan, type Plan } from './plan.ts';
import { isHostPortFree } from './ports.ts';
import { liveServices, selfAwareProbe, type LiveService } from './routes.ts';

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
  /** worst first; empty when the plan matches reality */
  drift: Drift[];
  /** this project's containers, as Docker reports them */
  live: LiveService[];
}

/** Injected so this module does not import the commands layer. */
export type BaseFileResolver = (dir: string, explicit?: string[]) => Promise<string[]>;

/** Injected for the same reason: the override's name and its recorded identity
 *  are `link`'s business. */
export interface OverrideProbe {
  file: string;
  identity: (dir: string) => Promise<{ project: string; label: string } | undefined>;
}

export async function projectContext(
  opts: ContextOptions,
  baseFiles: BaseFileResolver,
  override?: OverrideProbe,
): Promise<ProjectContext> {
  const files = await baseFiles(opts.dir, opts.files);
  const project = await resolveProject({
    dir: opts.dir,
    files,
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

  const all = await liveServices();
  const live = all.filter((s) => s.project === project.name);
  const drift = override
    ? await detectDrift({ dir: opts.dir, files, project, plan, override, live: all })
    : [];

  return { project, plan, drift, live };
}

/** Standalone so `plan` — which resolves differently, because it has to report
 *  a profile-gated project before it can build a plan at all — runs the same
 *  checks rather than its own approximation of them. */
export async function detectDrift(args: {
  dir: string;
  files: readonly string[];
  project: ComposeProject;
  plan: Plan;
  override: OverrideProbe;
  /** pass the containers if already fetched, to save a docker round trip */
  live?: readonly LiveService[];
}): Promise<Drift[]> {
  const { dir, files, project, plan, override } = args;
  const all = args.live ?? (await liveServices());
  const linked = await override.identity(dir);

  // The containers may be running under the name the override records rather
  // than the one compose derives now — that IS the rename case, and looking
  // only under the current name would report the project as simply not running.
  const mine = all.filter((s) => s.project === project.name || s.project === linked?.project);

  const found: Array<Drift | undefined> = [
    fileDrift({
      generated: await mtime(path.join(dir, override.file)),
      sources: await Promise.all(
        files.map(async (f) => ({ file: f, mtime: (await mtime(path.resolve(dir, f))) ?? 0 })),
      ),
    }),
    identityDrift(linked?.project, project.name),
    routeDrift(
      plannedAddresses(plan),
      liveAddresses(mine),
      mine.some((s) => s.state === 'running'),
    ),
  ];

  return rank(found.filter((d): d is Drift => d !== undefined));
}

const mtime = async (p: string): Promise<number | undefined> => {
  try {
    return (await stat(p)).mtimeMs;
  } catch {
    return undefined;
  }
};

/** Addresses on both sides are compared as strings, so they must be spelled the
 *  same way on both sides. */
export const plannedAddresses = (plan: Plan): string[] =>
  plan.routes.flatMap((r) =>
    r.kind === 'http' ? [r.host]
    : r.kind === 'tcp' ? [`127.0.0.1:${r.alloc.port}`]
    : [],
  );

export const liveAddresses = (services: readonly LiveService[]): string[] =>
  services
    .filter((s) => s.state === 'running')
    .flatMap((s) => s.endpoints.map((e) => e.address));
