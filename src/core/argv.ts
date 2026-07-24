/** Argument routing for the passthrough commands.
 *
 *  `unport up` is a wrapper, not a reimplementation, so every token it does not
 *  recognise has to reach `docker compose` untouched — and in the right place.
 *  Compose has two classes of flag: global ones that must come BEFORE the
 *  subcommand (`-f`, `-p`, `--profile`, `--env-file`) and subcommand ones that
 *  must come after (`-d`, `--build`, `--scale`). Appending everything to the
 *  tail turns `unport up -p foo` into `unknown flag: --project-name`, so the
 *  splitter has to know which class each flag belongs to.
 *
 *  Pure, and exported for testing: a wrapper that silently swallows a flag the
 *  user typed is worse than no wrapper at all. */

/** unport flags that consume the following argument. Used to find the command
 *  word without mistaking a flag's value for it (`unport --tld test up`). */
const VALUE_FLAGS = new Set([
  '-C', '--dir', '--tld', '--name', '-f', '--file', '--profile',
  '-p', '--port', '--format', '--project-name', '--env-file',
]);

/** Where the command word sits in argv, skipping over flags and their values. */
export function splitCommand(argv: readonly string[]): { command?: string; index: number } {
  for (let i = 0; i < argv.length; i++) {
    const a = argv[i]!;
    if (a === '--') return { index: i };
    if (a.startsWith('-')) {
      // `--tld=test` carries its value inline and consumes nothing extra.
      if (VALUE_FLAGS.has(a)) i++;
      continue;
    }
    return { command: a, index: i };
  }
  return { index: argv.length };
}

export interface PassthroughArgs {
  dir?: string;
  tld?: string;
  name?: string;
  /** compose files, also fed to `docker compose -f` */
  files: string[];
  profiles: string[];
  projectName?: string;
  envFiles: string[];
  noLink: boolean;
  dryRun: boolean;
  force: boolean;
  help: boolean;
  /** compose global flags we pass through verbatim, in the pre-subcommand slot */
  globals: string[];
  /** compose subcommand flags and service names, in the order the user gave them */
  rest: string[];
}

/** Compose global flags that take a value. Recognised only so they land before
 *  the subcommand; unport does not interpret them. */
const GLOBAL_VALUE = new Set(['--progress', '--parallel', '--ansi', '--project-directory']);
const GLOBAL_BOOL = new Set(['--compatibility']);

interface Token {
  flag: string;
  inline?: string;
}

const tokenize = (a: string): Token => {
  const i = a.indexOf('=');
  return i === -1 ? { flag: a } : { flag: a.slice(0, i), inline: a.slice(i + 1) };
};

export function splitPassthroughArgs(argv: readonly string[]): PassthroughArgs {
  const out: PassthroughArgs = {
    files: [], profiles: [], envFiles: [],
    noLink: false, dryRun: false, force: false, help: false,
    globals: [], rest: [],
  };

  for (let i = 0; i < argv.length; i++) {
    const arg = argv[i]!;

    // The escape hatch for any flag unport and compose both claim: everything
    // after `--` goes to compose exactly as written.
    if (arg === '--') {
      out.rest.push(...argv.slice(i + 1));
      break;
    }

    if (!arg.startsWith('-')) {
      out.rest.push(arg);
      continue;
    }

    const { flag, inline } = tokenize(arg);
    const take = (): string | undefined => inline ?? argv[++i];

    switch (flag) {
      case '-C': case '--dir': out.dir = take(); continue;
      case '--tld': out.tld = take(); continue;
      case '--name': out.name = take(); continue;
      case '-f': case '--file': { const v = take(); if (v) out.files.push(v); continue; }
      case '--profile': { const v = take(); if (v) out.profiles.push(v); continue; }
      case '-p': case '--project-name': out.projectName = take(); continue;
      case '--env-file': { const v = take(); if (v) out.envFiles.push(v); continue; }
      case '--no-link': out.noLink = true; continue;
      case '--dry-run': out.dryRun = true; continue;
      case '--force': out.force = true; continue;
      case '-h': case '--help': out.help = true; continue;
    }

    if (GLOBAL_BOOL.has(flag)) {
      out.globals.push(arg);
      continue;
    }
    if (GLOBAL_VALUE.has(flag)) {
      if (inline !== undefined) out.globals.push(arg);
      else {
        const v = take();
        out.globals.push(flag);
        if (v !== undefined) out.globals.push(v);
      }
      continue;
    }

    // Anything else is compose's business. Passed through as written, including
    // its value: we do not know which flags take one, and guessing would either
    // eat a service name or strip a value.
    out.rest.push(arg);
  }

  return out;
}

/** Did the user ask compose to detach?
 *
 *  It decides whether the address table can be printed after compose returns
 *  (detached) or has to be printed before it takes over the terminal
 *  (attached). `-d` also travels bundled, as in `-dV`. */
export const isDetached = (args: readonly string[]): boolean =>
  args.some((a) => a === '--detach' || (/^-[a-zA-Z]+$/.test(a) && a.includes('d')));

/** Render an argv for display so the user can paste it. */
export const shellJoin = (args: readonly string[]): string =>
  args.map((a) => (/^[\w@%+=:,./-]+$/.test(a) ? a : `'${a.replaceAll("'", `'\\''`)}'`)).join(' ');
