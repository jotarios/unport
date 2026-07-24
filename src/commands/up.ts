/** `unport up` — `docker compose up` with the transform already applied.
 *
 *  The override file is the primary mechanism (§5): `unport link && docker
 *  compose up` is the path that survives Makefiles, CI and teammates who have
 *  never installed unport. This command is sugar over that pair — it links if
 *  the override is missing or stale, makes sure the shared network and edge are
 *  there, then hands the terminal to compose.
 *
 *  Two rules follow from being a wrapper rather than a replacement:
 *
 *    - Every flag unport does not own reaches compose verbatim, in the position
 *      compose expects it (see core/argv.ts). `--` forces the rest through.
 *    - compose owns stdout, the terminal and Ctrl-C. We inherit stdio so build
 *      progress and logs stream live, and we return compose's exit code
 *      unchanged, because `unport up --wait || rollback` has to work. */

import { resolveProject, type ResolveOptions } from '../compose/resolve.ts';
import { isDetached, shellJoin, splitPassthroughArgs, type PassthroughArgs } from '../core/argv.ts';
import { readEnvVar, resolveLabel } from '../core/label.ts';
import { buildPlan, type Plan } from '../core/plan.ts';
import { isHostPortFree } from '../core/ports.ts';
import { selfAwareProbe } from '../core/routes.ts';
import { readState } from '../core/state.ts';
import { bold, cyan, dim, green, red, yellow } from '../util/fmt.ts';
import { addressLines, baseComposeFiles, writeLink } from './link.ts';
import {
  composeArgs,
  ensureEdge,
  linkState,
  overrideExists,
  runCompose,
  type LinkState,
} from './passthrough.ts';

const out = (s = ''): void => void process.stdout.write(`${s}\n`);
const err = (s = ''): void => void process.stderr.write(`${s}\n`);

const HELP = `
${bold('unport up')} — docker compose up, with the transform applied

${bold('USAGE')}
  unport up [service...] [compose flags]

Links the project if needed, starts the shared network and edge, then runs
\`docker compose up\`. Compose flags pass straight through:

  unport up -d --build
  unport up --wait api worker
  unport up -d --scale worker=3

${bold('UNPORT OPTIONS')}
  -C, --dir <path>     project directory (default: cwd)
      --tld <tld>      hostname suffix (default: test)
      --name <label>   hostname label, e.g. --name canals -> api.canals.test
  -f, --file <path>    compose file (repeatable)
      --profile <name> compose profile (repeatable)
      --no-link        run compose without refreshing the override
      --dry-run        print the compose command, change nothing
      --force          link despite blocking issues
  --                   everything after this goes to compose untouched
`;

export async function upCommand(raw: readonly string[]): Promise<number> {
  const a = splitPassthroughArgs(raw);
  if (a.help) {
    out(HELP);
    return 0;
  }

  const dir = a.dir ?? process.cwd();
  const tld = a.tld ?? 'test';

  // The override declares `unport` as an external network, so compose fails
  // outright without the install. Say so before it does, with the fix.
  const state = await readState();
  if (!state) {
    err(`${red('unport is not set up on this machine')}`);
    err(dim('  unport init'));
    return 1;
  }

  const baseFiles = await baseComposeFiles(dir, a.files);
  const resolveOpts: ResolveOptions = { dir, files: baseFiles, noCache: true };
  if (a.profiles.length) resolveOpts.profiles = a.profiles;
  if (a.envFiles.length) resolveOpts.envFiles = a.envFiles;
  if (a.projectName) resolveOpts.projectName = a.projectName;

  const project = await resolveProject(resolveOpts);
  const label = resolveLabel({
    flag: a.name,
    env: await readEnvVar(dir, 'UNPORT_NAME'),
    composeFile: project['x-unport']?.name,
    projectName: project.name,
  });
  const plan = await buildPlan(project, {
    tld,
    label: label.label,
    probe: await selfAwareProbe(project.name, isHostPortFree),
  });

  const link = await linkState(dir, baseFiles);

  if (a.dryRun) return dryRun(a, plan, project.name, baseFiles, link, dir);

  // --- link ---------------------------------------------------------------
  if (a.noLink) {
    if (link.action !== 'none') {
      err(`${yellow('!')} --no-link: the override is ${link.action === 'create' ? 'missing' : `older than ${link.because}`}`);
    }
  } else if (link.action !== 'none') {
    const blocking = plan.warnings.filter((w) => w.level === 'error');
    if (blocking.length > 0 && !a.force) {
      err(`${red('refusing to link')} — ${blocking.length} blocking issue(s):`);
      for (const e of blocking) err(`  ${red('✗')} ${e.service ? `${e.service}: ` : ''}${e.message}`);
      err(dim('run `unport plan` for detail, or --force to run anyway'));
      return 1;
    }
    const written = await writeLink({
      dir,
      baseFiles,
      plan,
      project,
      ...(a.name !== undefined ? { name: a.name } : {}),
    });
    out(
      link.action === 'create'
        ? `${green('linked')} ${cyan(plan.label)} ${dim(`(${written.touched.length} services)`)}`
        : `${green('relinked')} ${cyan(plan.label)} ${dim(`(${link.because} changed)`)}`,
    );
  }

  // --- machine ------------------------------------------------------------
  const problem = await ensureEdge();
  if (problem?.fatal) {
    err(`${red(problem.message)}`);
    return 1;
  }
  if (problem) err(`${yellow('!')} ${problem.message}`);

  // --- run ----------------------------------------------------------------
  const args = composeArgs({
    verb: 'up',
    args: a,
    baseFiles,
    projectName: project.name,
    withOverride: await overrideExists(dir),
  });
  const detached = isDetached(a.rest);

  // Attached, compose owns the terminal until Ctrl-C, so the table has to come
  // first — printing it "on success" would mean printing it at shutdown, when
  // the addresses are already dead.
  if (!detached && plan.routes.length > 0) {
    out();
    for (const line of addressLines(plan)) out(line);
    out();
  }

  const code = await runCompose(args, dir);

  if (detached && code === 0 && plan.routes.length > 0) {
    out();
    for (const line of addressLines(plan)) out(line);
    out();
    out(`  ${dim('logs:')} docker compose logs -f`);
    out(`  ${dim('stop:')} unport down`);
    out();
  }
  return code;
}

function dryRun(
  a: PassthroughArgs,
  plan: Plan,
  projectName: string,
  baseFiles: readonly string[],
  link: LinkState,
  dir: string,
): number {
  const willLink = !a.noLink && link.action !== 'none';
  out(
    a.noLink ? `${dim('--no-link:')} ${link.action === 'create' ? yellow('no override on disk') : dim('using the override as it is')}`
    : link.action === 'create' ? `${dim('would link')} ${cyan(plan.label)}`
    : link.action === 'refresh' ? `${dim('would relink')} ${cyan(plan.label)} ${dim(`(${link.because} changed)`)}`
    : `${dim('link is up to date')} ${cyan(plan.label)}`,
  );

  // Report the file list as it will be once linking has run — the override is
  // what makes the addresses below real.
  const routed = link.action !== 'create' || willLink;
  const args = composeArgs({ verb: 'up', args: a, baseFiles, projectName, withOverride: routed });
  out();
  out(`  ${dim(`cd ${dir} &&`)} docker ${shellJoin(args)}`);
  out();
  if (routed) {
    for (const line of addressLines(plan)) out(line);
  } else {
    out(`  ${yellow('nothing is routed')} ${dim("— the project's own `ports:` stay published")}`);
  }
  out();
  return 0;
}
