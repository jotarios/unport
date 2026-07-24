/** `unport down` — `docker compose down`, aimed at exactly what `up` started.
 *
 *  Tearing down is where a wrapper is most dangerous, because the failure is
 *  silent: compose exits 0 whether it removed twelve containers or none. Two
 *  things follow.
 *
 *  It must target the same project `up` did — same `-f` list, same `-p`. And it
 *  must still work when the compose file no longer resolves, because "I broke
 *  the YAML, now stop my containers" is exactly when you need it most. Compose
 *  can tear a project down from labels alone, so a resolution failure degrades
 *  to `docker compose -p <name> down` rather than to a dead end. */

import { resolveProject, type ResolveOptions } from '../compose/resolve.ts';
import type { ComposeProject } from '../compose/types.ts';
import { shellJoin, splitPassthroughArgs } from '../core/argv.ts';
import { edgeStatus } from '../core/edge.ts';
import {
  composeProjectsInDir,
  containersInProject,
  liveServices,
  type LiveService,
} from '../core/routes.ts';
import { bold, cyan, dim, red, yellow } from '../util/fmt.ts';
import { baseComposeFiles, overrideIdentity } from './link.ts';
import { composeArgs, overrideExists, runCompose } from './passthrough.ts';

const out = (s = ''): void => void process.stdout.write(`${s}\n`);
const err = (s = ''): void => void process.stderr.write(`${s}\n`);

/** Compose's own errors are multi-line and the useful line is rarely the first,
 *  so they are shown whole rather than truncated to a summary. */
const indent = (s: string): string =>
  s.split('\n').map((l) => dim(`  ${l}`)).join('\n');

const HELP = `
${bold('unport down')} — docker compose down for this project

${bold('USAGE')}
  unport down [compose flags]

Stops and removes the project's containers. Compose flags pass straight
through:

  unport down -v                 also remove named volumes
  unport down --rmi local        also remove built images
  unport down --remove-orphans

The override file and the certificate stay put, so \`unport up\` brings the same
addresses back. \`unport unlink\` is what removes them.

${bold('UNPORT OPTIONS')}
  -C, --dir <path>     project directory (default: cwd)
  -f, --file <path>    compose file (repeatable)
      --profile <name> compose profile (repeatable)
  -p, --project-name   tear down this project instead of the derived one
      --dry-run        print the compose command, change nothing
      --force          proceed despite a project-identity mismatch
  --                   everything after this goes to compose untouched
`;

export async function downCommand(raw: readonly string[]): Promise<number> {
  const a = splitPassthroughArgs(raw);
  if (a.help) {
    out(HELP);
    return 0;
  }

  const dir = a.dir ?? process.cwd();
  const baseFiles = await baseComposeFiles(dir, a.files);

  // A broken compose file must not stand between the user and their running
  // containers, so resolution is allowed to fail here — unlike in `up`, where
  // there is nothing to start without it.
  let project: ComposeProject | undefined;
  let resolveError: string | undefined;
  try {
    const opts: ResolveOptions = { dir, files: baseFiles, noCache: true };
    if (a.profiles.length) opts.profiles = a.profiles;
    if (a.envFiles.length) opts.envFiles = a.envFiles;
    if (a.projectName) opts.projectName = a.projectName;
    project = await resolveProject(opts);
  } catch (e) {
    resolveError = (e as Error).message;
  }

  const previous = await overrideIdentity(dir);
  const target = a.projectName ?? project?.name ?? previous?.project ?? soleProject(await composeProjectsInDir(dir));

  if (!target) {
    err(`${red('cannot tell which compose project this directory is')}`);
    if (resolveError) err(indent(resolveError));
    err(dim('  name it with -p, or run from the project directory'));
    return 1;
  }

  const orphans = await strandedProjects(dir, target, previous?.project);
  if (orphans.length > 0) {
    const mine = await containersInProject(target);
    const rc = reportStranded(orphans, target, mine.length > 0, a.rest, Boolean(a.projectName) || a.force);
    if (rc !== 0) return rc;
  }

  // Capture the routing table before it disappears — after the teardown the
  // labels are gone and there is nothing left to report.
  const routed = (await liveServices()).filter((s) => s.project === target);

  const args = composeArgs({
    verb: 'down',
    args: a,
    // Without a resolvable project there is no file list to hand compose; it
    // finds the containers by label from `-p` alone.
    baseFiles: project ? baseFiles : [],
    projectName: target,
    withOverride: Boolean(project) && (await overrideExists(dir)),
  });

  if (a.dryRun) {
    out(`  ${dim(`cd ${dir} &&`)} docker ${shellJoin(args)}`);
    return 0;
  }

  if (resolveError) {
    err(`${yellow('!')} the compose file does not resolve — tearing down by label`);
    err(indent(resolveError));
  }

  const code = await runCompose(args, dir);
  if (code !== 0) return code;

  await report(routed);
  return 0;
}

/** Only usable as an answer when it is unambiguous. */
const soleProject = (projects: readonly string[]): string | undefined =>
  projects.length === 1 ? projects[0] : undefined;

/** Projects this directory started that the current name no longer reaches.
 *
 *  Two independent signals, because neither survives every way the name can
 *  change. Docker stamps the originating directory on each container, which
 *  catches a changed COMPOSE_PROJECT_NAME — but goes stale the moment the
 *  directory is renamed, since the label still points at the old path. The
 *  override records the name it was generated for and moves with the folder,
 *  which is exactly the case the label misses. */
async function strandedProjects(
  dir: string,
  target: string,
  previous: string | undefined,
): Promise<string[]> {
  const candidates = new Set(await composeProjectsInDir(dir));
  if (previous) candidates.add(previous);
  candidates.delete(target);

  const stranded: string[] = [];
  for (const c of candidates) {
    if ((await containersInProject(c)).length > 0) stranded.push(c);
  }
  return stranded.sort();
}

/** Refuse when the teardown would hit nothing; warn when it would hit the right
 *  thing but leave something else behind. */
function reportStranded(
  orphans: readonly string[],
  target: string,
  targetHasContainers: boolean,
  rest: readonly string[],
  allowed: boolean,
): number {
  const list = orphans.map(bold).join(', ');

  if (targetHasContainers) {
    err(`${yellow('!')} containers from this directory also exist under ${list}`);
    err(dim(`  they are not touched by this teardown — unport down -p ${orphans[0]}`));
    return 0;
  }

  err(`${red('project mismatch')} — this directory resolves to ${bold(target)}, which has no containers.`);
  err(`  the ones started from here belong to ${list}`);
  err(dim('  compose would remove nothing and still exit 0'));
  if (rest.some((x) => x === '-v' || x === '--volumes')) {
    err(dim(`  with -v it would leave ${orphans.join(', ')}'s volumes behind too`));
  }
  err(dim(`  fix: unport down -p ${orphans[0]}${allowed ? '' : `   (or --force to use ${target} anyway)`}`));
  return allowed ? 0 : 1;
}

async function report(routed: readonly LiveService[]): Promise<void> {
  const gone = routed.flatMap((s) => s.endpoints.map((e) => ({ service: s.service, e })));
  if (gone.length > 0) {
    out();
    out(dim('no longer routed:'));
    for (const { service, e } of gone) {
      const address = e.kind === 'http' ? `https://${e.address}` : e.address;
      out(`  ${dim(address)} ${dim(`← ${service}:${e.containerPort}`)}`);
    }
  }

  // The edge holds :80 and :443 for as long as it runs. Once nothing is routed
  // it is pure overhead, and nothing else will ever say so.
  const remaining = (await liveServices()).filter((s) => s.state === 'running');
  if (remaining.length === 0) {
    const edge = await edgeStatus();
    if (edge.some((c) => c.state === 'running')) {
      out();
      out(dim('nothing is routed any more'));
      out(`  ${dim('free :80 and :443 with')} unport edge stop`);
    }
  } else {
    const projects = [...new Set(remaining.map((s) => s.label))].sort();
    out();
    out(`${dim('still running:')} ${cyan(projects.join(', '))}`);
  }
  out();
}
