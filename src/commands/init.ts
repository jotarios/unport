/** `unport init` / `unport uninstall` / `unport doctor`.
 *
 *  This is the only command that changes the machine rather than a project, and
 *  it asks to install a root certificate authority. That is the most invasive
 *  thing unport ever does, so the contract is:
 *    - every change is listed BEFORE anything happens
 *    - nothing runs without consent (--yes to skip, --dry-run to just look)
 *    - everything done is recorded in state.json so uninstall reverses exactly
 *      that and nothing else */

import { execFile, spawn } from 'node:child_process';
import { Resolver } from 'node:dns/promises';
import { mkdir, rm } from 'node:fs/promises';
import { createInterface } from 'node:readline/promises';
import { promisify } from 'node:util';
import { caExists, createCA, mintCert, trustStep, untrustStep } from '../core/ca.ts';
import {
  createNetwork, edgeDown, edgeStatus, edgeUp, networkExists, writeEdgeFiles,
} from '../core/edge.ts';
import { DNS_PORT, NETWORK, paths, resolverFile } from '../core/paths.ts';
import { preflight, type Check } from '../core/preflight.ts';
import { readState, writeState, EMPTY, type InstallState } from '../core/state.ts';
import { bold, cyan, dim, green, red, yellow } from '../util/fmt.ts';
import { out } from '../util/io.ts';

const run = promisify(execFile);

/** Run a command with the terminal attached, so sudo can prompt normally. */
function runInteractive(cmd: string, args: string[]): Promise<void> {
  return new Promise((resolve, reject) => {
    const child = spawn(cmd, args, { stdio: 'inherit' });
    child.on('error', reject);
    child.on('exit', (code) =>
      code === 0 ? resolve() : reject(new Error(`${cmd} exited ${code}`)),
    );
  });
}

function renderChecks(checks: readonly Check[]): void {
  for (const c of checks) {
    const mark =
      c.status === 'ok' ? green('✓') : c.status === 'warn' ? yellow('!') : red('✗');
    out(`  ${mark} ${c.name.padEnd(16)} ${dim(c.detail)}`);
    if (c.fix && c.status !== 'ok') out(`      ${dim('→ ' + c.fix)}`);
  }
}

export interface InitOptions {
  tld: string;
  yes?: boolean;
  dryRun?: boolean;
  /** skip the system trust store; certificates will not be trusted */
  noTrust?: boolean;
  /** regenerate the CA even if one exists (invalidates existing certs) */
  force?: boolean;
}

/** Everything init reads before it changes anything: the preflight result and
 *  the current state of the machine. All reads, no writes. */
interface InitFacts {
  p: ReturnType<typeof paths>;
  checks: readonly Check[];
  blocked: boolean;
  resolver: string;
  netExists: boolean;
  haveCA: boolean;
  existing: InstallState | undefined;
}

/** What init will actually do, decided once so the preview and the execute path
 *  can never disagree. */
interface InitPlan {
  createNetwork: boolean;
  /** keep the existing CA rather than regenerating it */
  keepCA: boolean;
  /** the CA is already in the trust store and unchanged — no sudo needed */
  alreadyTrusted: boolean;
  /** we will attempt to add the CA to the trust store */
  willTrust: boolean;
}

/*  initCommand is an orchestrator: gather facts, decide the plan, show it, then
 *  (unless --dry-run / declined) execute and verify.
 *
 *    gatherFacts ──▶ computeInitPlan ──▶ renderInitPlan   (preview)
 *                          │
 *                          ▼
 *                    executeInstall ──▶ verifyInstall     (act, then confirm)
 */
export async function initCommand(opts: InitOptions): Promise<number> {
  const facts = await gatherFacts(opts);
  renderPreflight(facts, opts.tld);

  if (facts.blocked && !opts.dryRun) {
    out();
    out(`${red('cannot continue')} — resolve the ✗ items above and run again.`);
    return 1;
  }
  if (facts.blocked) {
    out();
    out(`${yellow('note')} ${dim('preflight has failures; showing the plan anyway because this is a dry run')}`);
  }

  const plan = computeInitPlan(facts, opts);
  renderInitPlan(facts, plan, opts.tld);

  if (opts.dryRun) {
    out();
    out(dim('dry run — nothing was changed'));
    return 0;
  }
  if (!opts.yes && !(await confirm())) {
    out(dim('aborted'));
    return 1;
  }

  await executeInstall(opts, facts, plan);
  await verifyInstall(opts.tld);
  return 0;
}

async function gatherFacts(opts: InitOptions): Promise<InitFacts> {
  const checks = await preflight(opts.tld);
  return {
    p: paths(),
    checks,
    blocked: checks.some((c) => c.status === 'fail'),
    resolver: resolverFile(opts.tld),
    netExists: await networkExists(),
    haveCA: await caExists(),
    existing: await readState(),
  };
}

/** The decision core, kept pure so the tests can pin it. `keepCA === !freshCA`:
 *  createCA(force) regenerates iff (force || !haveCA), and nothing touches the
 *  CA between gatherFacts and the CA step, so the plan the preview shows is
 *  exactly what execute does (core/ca.ts). */
export function computeInitPlan(
  facts: { netExists: boolean; haveCA: boolean; existing: { caTrusted?: boolean } | undefined },
  opts: { force?: boolean; noTrust?: boolean },
): InitPlan {
  const keepCA = facts.haveCA && !opts.force;
  const alreadyTrusted = keepCA && Boolean(facts.existing?.caTrusted);
  return {
    createNetwork: !facts.netExists,
    keepCA,
    alreadyTrusted,
    willTrust: !opts.noTrust && !alreadyTrusted,
  };
}

/** header + PREFLIGHT + the check list. */
function renderPreflight(facts: InitFacts, tld: string): void {
  out();
  out(`${bold('unport init')} ${dim(`· tld .${tld}`)}`);
  out();
  out(bold('PREFLIGHT'));
  renderChecks(facts.checks);
}

/** The THIS WILL preview: every change stated before anything happens. Pure
 *  printing, driven entirely by the plan. */
function renderInitPlan(facts: InitFacts, plan: InitPlan, tld: string): void {
  const { p } = facts;
  out();
  out(bold('THIS WILL'));
  out(`  ${green('+')} create ${dim(p.root)}`);
  if (plan.createNetwork) out(`  ${green('+')} create the docker network ${cyan(NETWORK)}`);
  out(
    plan.keepCA
      ? `  ${dim('·')} keep the existing CA at ${dim(p.caCert)}`
      : `  ${green('+')} generate a local CA at ${dim(p.caCert)}`,
  );
  if (plan.willTrust) {
    out(`  ${yellow('!')} ${bold('trust that CA in your system keychain')} ${dim('(sudo)')}`);
  }
  out(`  ${green('+')} write ${dim(facts.resolver)} ${dim('(sudo)')} → 127.0.0.1:${DNS_PORT}`);
  out(`  ${green('+')} start 2 containers: ${dim('traefik (:80 :443), coredns (:' + DNS_PORT + ')')}`);
  out();
  out(dim(`  all of it reversible with \`unport uninstall\``));
}

/** Do everything the preview promised, recording each change in the state that
 *  `uninstall` reads back. Driven by the same plan the preview showed. */
async function executeInstall(opts: InitOptions, facts: InitFacts, plan: InitPlan): Promise<InstallState> {
  const { p, resolver } = facts;
  const tld = opts.tld;
  const state: InstallState = {
    ...EMPTY,
    tld,
    dnsPort: DNS_PORT,
    createdAt: new Date().toISOString(),
    files: [],
    networks: [],
  };

  out();
  await step('creating directories', async () => {
    await mkdir(p.certs, { recursive: true });
    await mkdir(p.dynamic, { recursive: true });
  });

  if (plan.createNetwork) {
    await step(`creating network ${NETWORK}`, async () => {
      await createNetwork();
      state.networks.push(NETWORK);
    });
  }

  await step('local CA', async () => {
    await createCA(opts.force);
    state.files.push(p.caCert, p.caKey);
  });
  if (plan.keepCA) {
    out(`      ${dim('kept the existing CA — regenerating would invalidate every minted certificate (--force)')}`);
  }

  await step(`minting a fallback certificate for *.${tld}`, async () => {
    await mintCert('*', tld);
  });

  await step('writing edge configuration', async () => {
    state.files.push(...(await writeEdgeFiles(tld)));
  });

  // Re-running init must not re-prompt for sudo when the CA is unchanged and
  // already trusted — an idempotent command should be quiet the second time.
  if (opts.noTrust) {
    out(`  ${dim('·')} skipping the system trust store ${dim('(--no-trust)')}`);
  } else if (plan.alreadyTrusted) {
    state.caTrusted = true;
    out(`  ${green('✓')} CA already trusted ${dim('(unchanged)')}`);
  } else {
    const t = trustStep(p.caCert);
    out(`  ${yellow('→')} ${t.what}`);
    try {
      await runInteractive(t.cmd, t.args);
      state.caTrusted = true;
      out(`  ${green('✓')} CA trusted`);
    } catch {
      out(`  ${yellow('!')} CA not trusted — browsers will warn. Retry with:`);
      out(`      ${dim([t.cmd, ...t.args].join(' '))}`);
    }
  }

  out(`  ${yellow('→')} writing ${resolver} (sudo)`);
  try {
    await runInteractive('sudo', [
      'sh', '-c',
      `mkdir -p /etc/resolver && printf 'nameserver 127.0.0.1\\nport ${DNS_PORT}\\n' > ${resolver}`,
    ]);
    state.resolver = resolver;
    out(`  ${green('✓')} resolver installed`);
  } catch {
    if (facts.existing?.resolver) state.resolver = facts.existing.resolver;
    out(`  ${yellow('!')} could not write ${resolver}. Run manually:`);
    out(`      ${dim(`sudo sh -c "mkdir -p /etc/resolver && printf 'nameserver 127.0.0.1\\nport ${DNS_PORT}\\n' > ${resolver}"`)}`);
  }

  await step('starting the edge', async () => {
    await edgeUp();
  });

  await writeState(state);
  return state;
}

/** Confirm the edge came up and DNS answers, rather than assuming it did. */
async function verifyInstall(tld: string): Promise<void> {
  out();
  out(bold('VERIFY'));
  const containers = await edgeStatus();
  for (const c of containers) {
    const okc = c.state === 'running';
    out(`  ${okc ? green('✓') : red('✗')} ${c.service.padEnd(16)} ${dim(c.state)}`);
  }
  await verifyDns(tld);

  out();
  out(`  ${dim('next:')} cd your-project && unport link && docker compose up -d`);
  out();
}

async function verifyDns(tld: string): Promise<void> {
  const probe = `probe.unport.${tld}`;
  // Query our own DNS server directly with the built-in resolver (c-ares), so
  // the verify step never depends on `dig` being installed.
  const resolver = new Resolver({ timeout: 2000, tries: 1 });
  resolver.setServers([`127.0.0.1:${DNS_PORT}`]);
  try {
    const answers = await resolver.resolve4(probe);
    if (answers.includes('127.0.0.1')) {
      out(`  ${green('✓')} ${'dns'.padEnd(16)} ${dim(`${probe} → 127.0.0.1`)}`);
    } else {
      out(`  ${red('✗')} ${'dns'.padEnd(16)} ${dim(`${probe} → "${answers.join(', ') || 'no answer'}"`)}`);
    }
  } catch (err) {
    const why = (err as NodeJS.ErrnoException).code ?? (err as Error).message;
    out(`  ${red('✗')} ${'dns'.padEnd(16)} ${dim(`no answer from 127.0.0.1:${DNS_PORT} (${why})`)}`);
  }

  // The system resolver is a separate question from the DNS server working.
  try {
    const { stdout } = await run('dscacheutil', ['-q', 'host', '-a', 'name', `probe.unport.${tld}`]);
    if (!/127\.0\.0\.1/.test(stdout)) {
      out(`  ${yellow('!')} ${'system dns'.padEnd(16)} ${dim('resolver not picked up yet — try a new shell, or `sudo dscacheutil -flushcache`')}`);
    } else {
      out(`  ${green('✓')} ${'system dns'.padEnd(16)} ${dim('resolver active')}`);
    }
  } catch {
    /* non-macOS */
  }
}

async function step(what: string, fn: () => Promise<void>): Promise<void> {
  try {
    await fn();
    out(`  ${green('✓')} ${what}`);
  } catch (err) {
    out(`  ${red('✗')} ${what} — ${(err as Error).message.split('\n')[0]}`);
    throw err;
  }
}

async function confirm(): Promise<boolean> {
  if (!process.stdin.isTTY) {
    out();
    out(dim('not a tty — pass --yes to proceed non-interactively'));
    return false;
  }
  const rl = createInterface({ input: process.stdin, output: process.stdout });
  try {
    const a = await rl.question(`\n${bold('proceed?')} ${dim('[y/N] ')}`);
    return /^y(es)?$/i.test(a.trim());
  } finally {
    rl.close();
  }
}

export async function uninstallCommand(opts: { yes?: boolean }): Promise<number> {
  const p = paths();
  const state = await readState();

  if (!state) {
    out(dim('unport is not installed (no state.json found)'));
    return 0;
  }

  out();
  out(`${bold('unport uninstall')}`);
  out(`  ${red('-')} stop and remove the edge containers`);
  if (state.networks.length) out(`  ${red('-')} remove network ${state.networks.join(', ')}`);
  if (state.resolver) out(`  ${red('-')} ${state.resolver} ${dim('(sudo)')}`);
  if (state.caTrusted) out(`  ${red('-')} untrust the CA in your keychain ${dim('(sudo)')}`);
  out(`  ${red('-')} ${p.root}`);
  out();
  out(dim('  project files are left alone — run `unport unlink` per project'));

  if (!opts.yes && !(await confirm())) {
    out(dim('aborted'));
    return 1;
  }

  out();
  await soft('stopping the edge', () => edgeDown());

  for (const n of state.networks) {
    await soft(`removing network ${n}`, () => run('docker', ['network', 'rm', n]));
  }

  if (state.caTrusted) {
    const u = untrustStep(p.caCert);
    out(`  ${yellow('→')} ${u.what}`);
    await runInteractive(u.cmd, u.args).catch(() => {
      out(`  ${yellow('!')} could not untrust automatically — run: ${dim([u.cmd, ...u.args].join(' '))}`);
    });
  }

  if (state.resolver) {
    await runInteractive('sudo', ['rm', '-f', state.resolver]).catch(() => {
      out(`  ${yellow('!')} could not remove ${state.resolver} — run: ${dim(`sudo rm ${state.resolver}`)}`);
    });
  }

  await soft(`removing ${p.root}`, () => rm(p.root, { recursive: true, force: true }));

  out();
  out(`  ${green('done')} ${dim('— the machine is back to how it was')}`);
  out();
  return 0;
}

async function soft(what: string, fn: () => Promise<unknown>): Promise<void> {
  try {
    await fn();
    out(`  ${green('✓')} ${what}`);
  } catch {
    out(`  ${yellow('!')} ${what} ${dim('(already gone)')}`);
  }
}

export async function doctorCommand(opts: { tld: string }): Promise<number> {
  out();
  out(`${bold('unport doctor')} ${dim(`· tld .${opts.tld}`)}`);
  out();
  const checks = await preflight(opts.tld);
  renderChecks(checks);

  const state = await readState();
  out();
  out(bold('INSTALL'));
  if (!state) {
    out(`  ${yellow('!')} ${'installed'.padEnd(16)} ${dim('no — run `unport init`')}`);
  } else {
    out(`  ${green('✓')} ${'installed'.padEnd(16)} ${dim(`${state.createdAt} · tld .${state.tld}`)}`);
    out(`  ${state.caTrusted ? green('✓') : yellow('!')} ${'ca trusted'.padEnd(16)} ${dim(state.caTrusted ? 'yes' : 'no — browsers will warn')}`);
    const containers = await edgeStatus();
    if (containers.length === 0) {
      out(`  ${red('✗')} ${'edge'.padEnd(16)} ${dim('not running — `unport edge start`')}`);
    } else {
      for (const c of containers) {
        out(`  ${c.state === 'running' ? green('✓') : red('✗')} ${c.service.padEnd(16)} ${dim(c.state)}`);
      }
    }
  }
  out();
  return checks.some((c) => c.status === 'fail') ? 1 : 0;
}
