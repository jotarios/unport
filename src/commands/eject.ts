/** `unport eject` — leave unport with your setup intact.
 *
 *  `link` keeps the routing config in a hidden `.unport.override.yml` that says
 *  "do not edit" and is wired in through `.env`; the project depends on unport
 *  to regenerate and manage it. That is a door, and a tool that cannot be left
 *  cleanly should not be adopted (§2 — "unport should never be a one-way door").
 *
 *  eject is the exit. It writes the same override as a real, committable compose
 *  file the developer owns — no "regenerate with unport" banner — removes the
 *  hidden override and its `.env` wiring, and prints the plain `docker compose`
 *  command that runs it. What it does NOT touch is the machine-wide edge from
 *  `unport init` (the network, CA and DNS resolver): the ejected file still
 *  routes through it, so the honest note says so rather than implying the
 *  project is now free-standing. */

import { access, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveProject } from '../compose/resolve.ts';
import { readEnvVar, resolveLabel } from '../core/label.ts';
import { buildOverride } from '../core/override.ts';
import { buildPlan } from '../core/plan.ts';
import { isHostPortFree } from '../core/ports.ts';
import { selfAwareProbe } from '../core/routes.ts';
import { bold, cyan, dim, green, red, yellow } from '../util/fmt.ts';
import { baseComposeFiles, clearLinkState, OVERRIDE_FILE } from './link.ts';

/** A plain, non-hidden name the developer commits. Deliberately NOT a compose
 *  magic name (`compose.override.yml`): eject prints an explicit `-f` command
 *  rather than relying on auto-loading, and must never clobber a file the
 *  project already keeps. */
export const EJECT_FILE = 'compose.unport.yml';

export interface EjectOptions {
  dir: string;
  tld: string;
  out?: string;
  files?: string[];
  profiles?: string[];
  force?: boolean;
  dryRun?: boolean;
  name?: string;
}

const exists = (p: string): Promise<boolean> =>
  access(p).then(() => true).catch(() => false);

/** The exact command that runs an ejected project without unport in the loop. */
export function ejectRunCommand(baseFiles: readonly string[], out: string): string {
  const files = [...baseFiles, out];
  return `docker compose ${files.map((f) => `-f ${f}`).join(' ')} up -d`;
}

/** The header an ejected file carries — a file the developer now owns, with the
 *  run command and the edge dependency stated plainly. Deterministic (no
 *  timestamp) so re-ejecting produces an identical diff. */
export function ejectHeader(args: { project: string; label: string; command: string }): string {
  return [
    '# Ejected from unport — a plain compose file now. Edit it freely.',
    `# project: ${args.project}   label: ${args.label}`,
    '#',
    '# unport no longer manages this file. Run the project with:',
    `#   ${args.command}`,
    '#',
    '# Routing still needs the shared edge from `unport init` (the `unport`',
    '# network, the trusted CA and the DNS resolver) — those are machine-wide.',
    '',
  ].join('\n');
}

export async function ejectCommand(opts: EjectOptions): Promise<number> {
  const out = (s = ''): void => void process.stdout.write(`${s}\n`);
  const err = (s = ''): void => void process.stderr.write(`${s}\n`);
  const outFile = opts.out ?? EJECT_FILE;
  const outPath = path.join(opts.dir, outFile);

  // Never clobber. An ejected file is meant to be committed and hand-edited;
  // silently overwriting it would throw away exactly the edits eject exists to
  // enable.
  if (!opts.dryRun && !opts.force && (await exists(outPath))) {
    err(`${red('refusing to overwrite')} ${outFile}`);
    err(dim('it already exists — pass --force to regenerate it, or --out <file> for a different name'));
    return 1;
  }

  // Resolve the BASE project, exactly as link does: when the project is already
  // linked, COMPOSE_FILE points compose at our own override, and resolving that
  // would feed unport its own output (routed services look internal and vanish).
  const baseFiles = await baseComposeFiles(opts.dir, opts.files);
  const resolveOpts: Parameters<typeof resolveProject>[0] = {
    dir: opts.dir,
    noCache: true,
    files: baseFiles,
  };
  if (opts.profiles) resolveOpts.profiles = opts.profiles;

  const project = await resolveProject(resolveOpts);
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

  const errors = plan.warnings.filter((w) => w.level === 'error');
  if (errors.length > 0 && !opts.force) {
    err(`${red('refusing to eject')} — ${errors.length} blocking issue(s):`);
    for (const e of errors) err(`  ${red('✗')} ${e.service ? `${e.service}: ` : ''}${e.message}`);
    err(dim('run `unport plan` for detail, or --force to eject anyway'));
    return 1;
  }

  const command = ejectRunCommand(baseFiles, outFile);
  const header = ejectHeader({ project: plan.project, label: plan.label, command });
  const { yaml, touched, envRewrites } = buildOverride({ plan, project, header });

  if (opts.dryRun) {
    out(dim(`--- ${outFile} ---`));
    out(yaml.trimEnd());
    out();
    out(dim('run it with:'));
    out(`  ${command}`);
    return 0;
  }

  // Write the standalone file BEFORE clearing the managed one, so a failure
  // never leaves the project with neither.
  await writeFile(outPath, yaml, 'utf8');
  const cleared = await clearLinkState(opts.dir);

  out();
  out(`${bold('ejected')} ${cyan(plan.label)}${plan.label === plan.project ? '' : dim(`  (compose project: ${plan.project})`)}`);
  out(`  ${green('+')} ${outFile} ${dim(`(${touched.length} service${touched.length === 1 ? '' : 's'} — commit this)`)}`);
  if (cleared.override) out(`  ${red('-')} ${OVERRIDE_FILE} ${dim('(unport no longer manages this project)')}`);
  if (cleared.env === 'removed') out(`  ${red('-')} .env ${dim('(created by unport, now empty)')}`);
  else if (cleared.env === 'stripped') out(`  ${red('~')} .env ${dim('removed unport from COMPOSE_FILE')}`);

  if (envRewrites.length > 0) {
    out();
    out(`  ${yellow('!')} ${envRewrites.length} self-advertised address(es) baked into the file:`);
    for (const e of envRewrites) out(`      ${e.service}.${e.key} ${dim(`${e.from} → ${e.to}`)}`);
  }

  out();
  out(`  ${dim('run:')}  ${command}`);
  out(`  ${dim('note:')} routing still needs \`unport init\`'s edge (network, CA, DNS)`);
  out();
  return 0;
}

export const _internal = { ejectRunCommand, ejectHeader };
