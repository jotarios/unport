/** `unport link` / `unport unlink` — the primary path.
 *
 *  link writes a compose override and wires COMPOSE_FILE so that the command
 *  developers already have in muscle memory keeps working:
 *
 *      unport link && docker compose up
 *
 *  Unport is a generator, not a replacement for the compose CLI. That survives
 *  shell aliases, Makefiles, CI scripts, IDE integrations and teammates who
 *  have never installed unport.
 *
 *  Compose-file discovery and the `.env` wiring live in ./compose-files.ts; the
 *  override file's identity read-back lives in core/override.ts. This module is
 *  just the two commands. */

import { access, readFile, unlink as rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { resolveProject } from '../compose/resolve.ts';
import type { ComposeProject } from '../compose/types.ts';
import { mintCert } from '../core/ca.ts';
import { readEnvVar, removeEnvVar, resolveLabel, upsertEnvVar } from '../core/label.ts';
import { paths } from '../core/paths.ts';
import { buildOverride, OVERRIDE_FILE, type OverrideResult } from '../core/override.ts';
import { buildPlan, type Plan } from '../core/plan.ts';
import { isHostPortFree } from '../core/ports.ts';
import { selfAwareProbe } from '../core/routes.ts';
import { bold, cyan, dim, green, red, yellow } from '../util/fmt.ts';
import { out } from '../util/io.ts';
import { baseComposeFiles, detectComposeFiles, planEnvUpdate, stripFromEnv } from './compose-files.ts';

const exists = async (p: string): Promise<boolean> =>
  access(p).then(() => true).catch(() => false);

export interface LinkOptions {
  dir: string;
  tld: string;
  files?: string[];
  profiles?: string[];
  dryRun?: boolean;
  force?: boolean;
  name?: string;
}

export async function linkCommand(opts: LinkOptions): Promise<number> {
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
    process.stderr.write(`${red('refusing to link')} — ${errors.length} blocking issue(s):\n`);
    for (const e of errors) {
      process.stderr.write(`  ${red('✗')} ${e.service ? `${e.service}: ` : ''}${e.message}\n`);
    }
    process.stderr.write(`${dim('run `unport plan` for detail, or --force to link anyway')}\n`);
    return 1;
  }

  if (opts.dryRun) {
    const { yaml } = buildOverride({ plan, project });
    const envUpdate = await planEnvUpdate(path.join(opts.dir, '.env'), baseFiles);
    out(dim(`--- ${OVERRIDE_FILE} ---`));
    out(yaml.trimEnd());
    out();
    out(dim('--- .env ---'));
    out(envUpdate.action === 'none' ? dim('  (already wired)') : envUpdate.line);
    return 0;
  }

  const written = await writeLink({
    dir: opts.dir,
    baseFiles,
    plan,
    project,
    ...(opts.name !== undefined ? { name: opts.name } : {}),
  });

  out();
  out(`${bold('linked')} ${cyan(plan.label)}${plan.label === plan.project ? '' : dim(`  (compose project: ${plan.project})`)}`);
  if (label.raw !== undefined) {
    out(`  ${yellow('!')} name ${dim(`"${label.raw}" normalized to "${plan.label}" for DNS`)}`);
  }
  out(`  ${green('+')} ${OVERRIDE_FILE} ${dim(`(${written.touched.length} services)`)}`);
  out(
    written.env === 'none'
      ? `  ${dim('·')} .env ${dim('already wired')}`
      : `  ${green(written.env === 'create' ? '+' : '~')} .env ${dim(`COMPOSE_FILE=${written.envValue}`)}`,
  );
  if (written.minted) out(`  ${green('+')} certificate ${dim(written.minted)}`);

  if (written.envRewrites.length > 0) {
    out();
    out(`  ${yellow('!')} rewrote ${written.envRewrites.length} self-advertised address(es):`);
    for (const e of written.envRewrites) out(`      ${e.service}.${e.key} ${dim(`${e.from} → ${e.to}`)}`);
  }

  out();
  for (const line of addressLines(plan)) out(line);

  // The host guard (§4.12) changes what the dev server sees, so say so here
  // where the user is acting, not only in `plan`. Detail stays in `plan`.
  const guards = plan.warnings.filter((w) => w.code === 'host-guard');
  if (guards.length > 0) {
    out();
    for (const g of guards) {
      out(`  ${yellow('!')} ${g.service} ${dim('is a dev server — routed so it accepts the .test hostname (x-unport.devServer: false to opt out)')}`);
    }
  }

  out();
  out(`  ${dim('next:')} docker compose up -d`);
  out(`  ${dim('undo:')} unport unlink`);
  out();
  return 0;
}

export interface LinkResult {
  touched: string[];
  envRewrites: OverrideResult['envRewrites'];
  env: 'create' | 'update' | 'none';
  envValue: string;
  /** the wildcard a certificate was minted for, when one was */
  minted?: string;
}

/** Everything `link` writes to disk, without the reporting.
 *
 *  `up` needs the same side effects with a one-line summary rather than the
 *  full banner, and two code paths that write the override slightly
 *  differently is exactly how a wrapper and its primary command start
 *  disagreeing about what is on disk. */
export async function writeLink(args: {
  dir: string;
  baseFiles: readonly string[];
  plan: Plan;
  project: ComposeProject;
  name?: string;
}): Promise<LinkResult> {
  const { dir, plan, project } = args;
  const { yaml, touched, envRewrites } = buildOverride({ plan, project });
  const envPath = path.join(dir, '.env');
  const envUpdate = await planEnvUpdate(envPath, [...args.baseFiles]);

  await writeFile(path.join(dir, OVERRIDE_FILE), yaml, 'utf8');

  let envBody = envUpdate.action === 'none' ? await readFile(envPath, 'utf8').catch(() => '') : envUpdate.content;
  // Persist a flag-supplied label so later commands agree with this one.
  if (args.name !== undefined) envBody = upsertEnvVar(envBody, 'UNPORT_NAME', plan.label);
  if (envUpdate.action !== 'none' || args.name !== undefined) await writeFile(envPath, envBody, 'utf8');

  // Wildcards are single-label: the `*.<tld>` fallback minted at init does NOT
  // cover `api.<label>.<tld>`, so each project needs its own certificate
  // (§4.6). Traefik's file provider watches the directory and hot-reloads.
  let minted: string | undefined;
  if (plan.routes.some((r) => r.kind === 'http') && (await caExists())) {
    try {
      await mintCert(plan.label, plan.tld);
      minted = `*.${plan.label}.${plan.tld}`;
    } catch (err) {
      process.stderr.write(`${yellow('!')} could not mint a certificate: ${(err as Error).message}\n`);
    }
  }

  return {
    touched,
    envRewrites,
    env: envUpdate.action,
    envValue: envUpdate.value,
    ...(minted ? { minted } : {}),
  };
}

/** The address table. */
export function addressLines(plan: Plan): string[] {
  const lines: string[] = [];
  for (const r of plan.routes) {
    if (r.kind === 'http') {
      lines.push(`  ${green('https://' + r.host)} ${dim(`→ ${r.service}:${r.containerPort}`)}`);
    }
  }
  for (const r of plan.routes) {
    if (r.kind === 'tcp') {
      const tag = r.alloc.reason === 'preserved' ? dim('kept') : yellow('moved');
      lines.push(`  ${cyan(`127.0.0.1:${r.alloc.port}`)} ${dim(`→ ${r.service}:${r.containerPort}`)} ${tag}`);
    }
  }
  return lines;
}

const caExists = (): Promise<boolean> =>
  access(paths().caCert).then(() => true).catch(() => false);

export type ClearedEnv = 'removed' | 'stripped' | 'none';

export interface ClearedLink {
  /** the .unport.override.yml file was present and removed */
  override: boolean;
  env: ClearedEnv;
}

/** Undo everything `link` wrote to a repo: the override file and the
 *  COMPOSE_FILE / UNPORT_NAME wiring in `.env`. Both `unlink` and `eject` need
 *  this, and the rule for what counts as unport residue in `.env` is subtle
 *  enough (§ the redundant-COMPOSE_FILE case) that it must live in one place. */
export async function clearLinkState(dir: string): Promise<ClearedLink> {
  const overridePath = path.join(dir, OVERRIDE_FILE);
  const envPath = path.join(dir, '.env');
  const cleared: ClearedLink = { override: false, env: 'none' };

  if (await exists(overridePath)) {
    await rm(overridePath);
    cleared.override = true;
  }

  if (await exists(envPath)) {
    const before = await readFile(envPath, 'utf8');
    // A COMPOSE_FILE that merely restates what compose discovers on its own is
    // residue from linking, not the project's own configuration. Leaving it
    // behind means the repo was not actually restored.
    const after = removeEnvVar(stripFromEnv(before, await detectComposeFiles(dir)), 'UNPORT_NAME');
    if (after !== before) {
      if (after.trim() === '') {
        await rm(envPath);
        cleared.env = 'removed';
      } else {
        await writeFile(envPath, after, 'utf8');
        cleared.env = 'stripped';
      }
    }
  }
  return cleared;
}

export async function unlinkCommand(opts: { dir: string }): Promise<number> {
  const cleared = await clearLinkState(opts.dir);
  let changed = 0;

  if (cleared.override) {
    out(`  ${red('-')} ${OVERRIDE_FILE}`);
    changed++;
  }
  if (cleared.env === 'removed') {
    out(`  ${red('-')} .env ${dim('(created by unport, now empty)')}`);
    changed++;
  } else if (cleared.env === 'stripped') {
    out(`  ${red('~')} .env ${dim('removed unport from COMPOSE_FILE')}`);
    changed++;
  }

  out(changed === 0 ? dim('  nothing to unlink') : `\n  ${dim('`docker compose up` is back to its original behaviour')}`);
  return 0;
}
