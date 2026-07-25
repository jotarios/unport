#!/usr/bin/env node
import { readFileSync } from 'node:fs';
import { parseArgs } from 'node:util';
import { caCommand } from './commands/ca.ts';
import { connectCommand } from './commands/connect.ts';
import { ejectCommand } from './commands/eject.ts';
import { doctorCommand, initCommand, uninstallCommand } from './commands/init.ts';
import { linkCommand, unlinkCommand } from './commands/link.ts';
import { lsCommand } from './commands/ls.ts';
import { envCommand } from './commands/env.ts';
import { openCommand } from './commands/open.ts';
import { urlCommand } from './commands/url.ts';
import { planCommand } from './commands/plan.ts';
import { bold, dim, red } from './util/fmt.ts';

// Read from package.json so the version has a single source of truth. Resolves
// to <root>/package.json from both src/cli.ts (dev) and dist/cli.js (built);
// npm always ships package.json in the published tarball.
const VERSION = (
  JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8')) as { version: string }
).version;

const USAGE = `
${bold('unport')} — run Docker Compose projects without publishing host ports

${bold('USAGE')}
  unport <command> [options]

${bold('COMMANDS')}
  plan          Show what unport would do to this project. Read-only.
  link          Write the compose override so \`docker compose up\` routes by hostname.
  unlink        Remove the override and restore plain compose behaviour.
  eject         Write the override as a real compose file you own; leave unport behind.
  init          Set up this machine: CA, DNS resolver, shared network, edge.
  uninstall     Reverse everything init did.
  ls            Every routed service on the machine, across all projects.
  url [svc]     Print one address, for scripting: curl $(unport url api)/health
  env [svc]     Connection variables for host tooling: eval $(unport env)
  open [svc]    Open a routed service in the browser.
  connect <svc> Forward a database/TCP service to a local port; holds open until Ctrl-C.
  doctor        Diagnose the install and this machine.
  ca            path | trust | untrust — the local certificate authority.
  edge          start | stop | status — manage the edge containers.

${bold('OPTIONS')}
  -f, --file <path>      compose file (repeatable)
      --profile <name>   compose profile (repeatable)
  -C, --dir <path>       project directory (default: cwd)
      --tld <tld>        hostname suffix (default: test)
      --name <label>     hostname label, e.g. --name canals -> api.canals.test
                         (hostnames only; compose's project name is untouched)
      --json             machine-readable output
  -a, --all              (ls) include stopped containers; (url) print every address
  -p, --port <n>         (url) disambiguate a service with several ports;
                         (connect) local port to bind (default: the port the project asked for)
      --format <fmt>     (env) shell | dotenv | json   (default: shell)
      --out <file>       (eject) filename to write   (default: compose.unport.yml)
      --print            (open) print the URL instead of launching a browser
      --dry-run          (link, eject) print what would be written, change nothing
      --force            (link) link despite blocking issues; (init) regenerate the CA;
                         (open) open even if the page would fail
  -y, --yes              (init) skip the confirmation prompt
      --no-trust         (init) do not touch the system trust store
      --no-cache         bypass the resolved-project cache
  -h, --help             show this help
  -v, --version          show version
`;

export async function main(argv: string[]): Promise<number> {
  const { values, positionals } = parseArgs({
    args: argv,
    allowPositionals: true,
    strict: false,
    options: {
      file: { type: 'string', short: 'f', multiple: true },
      profile: { type: 'string', multiple: true },
      dir: { type: 'string', short: 'C' },
      tld: { type: 'string' },
      name: { type: 'string' },
      json: { type: 'boolean' },
      'no-cache': { type: 'boolean' },
      'dry-run': { type: 'boolean' },
      force: { type: 'boolean' },
      yes: { type: 'boolean', short: 'y' },
      'no-trust': { type: 'boolean' },
      all: { type: 'boolean', short: 'a' },
      port: { type: 'string', short: 'p' },
      format: { type: 'string' },
      out: { type: 'string' },
      print: { type: 'boolean' },
      help: { type: 'boolean', short: 'h' },
      version: { type: 'boolean', short: 'v' },
    },
  });

  if (values['version']) {
    process.stdout.write(`${VERSION}\n`);
    return 0;
  }

  const cmd = positionals[0];
  if (values['help'] || !cmd) {
    process.stdout.write(`${USAGE}\n`);
    return cmd ? 0 : 1;
  }

  const tld = (values['tld'] as string | undefined) ?? 'test';

  switch (cmd) {
    case 'init':
      return initCommand({
        tld,
        ...(values['yes'] ? { yes: true } : {}),
        ...(values['dry-run'] ? { dryRun: true } : {}),
        ...(values['no-trust'] ? { noTrust: true } : {}),
        ...(values['force'] ? { force: true } : {}),
      });
    case 'uninstall':
      return uninstallCommand({ ...(values['yes'] ? { yes: true } : {}) });
    case 'ls':
      return lsCommand({
        ...(values['json'] ? { json: true } : {}),
        ...(values['all'] ? { all: true } : {}),
      });
    case 'url': {
      const port = values['port'] ? Number(values['port']) : undefined;
      if (port !== undefined && !Number.isFinite(port)) {
        process.stderr.write(`${red('--port must be a number')}\n`);
        return 1;
      }
      return urlCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld,
        ...(positionals[1] ? { target: positionals[1] } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(values['all'] ? { all: true } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
      });
    }
    case 'env': {
      const f = (values['format'] as string | undefined) ?? 'shell';
      if (f !== 'shell' && f !== 'dotenv' && f !== 'json') {
        process.stderr.write(`${red('--format must be shell, dotenv or json')}\n`);
        return 1;
      }
      return envCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld,
        format: f,
        ...(positionals[1] ? { service: positionals[1] } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
      });
    }
    case 'open':
      return openCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld,
        ...(positionals[1] ? { target: positionals[1] } : {}),
        ...(values['print'] ? { print: true } : {}),
        ...(values['force'] ? { force: true } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
      });
    case 'connect': {
      const port = values['port'] ? Number(values['port']) : undefined;
      if (port !== undefined && !Number.isFinite(port)) {
        process.stderr.write(`${red('--port must be a number')}\n`);
        return 1;
      }
      return connectCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld,
        ...(positionals[1] ? { target: positionals[1] } : {}),
        ...(port !== undefined ? { port } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
      });
    }
    case 'ca':
      return caCommand(positionals[1] ?? 'path');
    case 'doctor':
      return doctorCommand({ tld });
    case 'edge': {
      const { edgeDown, edgeStatus, edgeUp } = await import('./core/edge.ts');
      const sub = positionals[1] ?? 'status';
      if (sub === 'start') { await edgeUp(); process.stdout.write('edge started\n'); return 0; }
      if (sub === 'stop') { await edgeDown(); process.stdout.write('edge stopped\n'); return 0; }
      for (const c of await edgeStatus()) process.stdout.write(`${c.service}\t${c.state}\n`);
      return 0;
    }
    case 'link':
      return linkCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld: (values['tld'] as string | undefined) ?? 'test',
        ...(values['name'] ? { name: values['name'] as string } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
        ...(values['dry-run'] ? { dryRun: true } : {}),
        ...(values['force'] ? { force: true } : {}),
      });
    case 'unlink':
      return unlinkCommand({ dir: (values['dir'] as string | undefined) ?? process.cwd() });
    case 'eject':
      return ejectCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld,
        ...(values['name'] ? { name: values['name'] as string } : {}),
        ...(values['out'] ? { out: values['out'] as string } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
        ...(values['dry-run'] ? { dryRun: true } : {}),
        ...(values['force'] ? { force: true } : {}),
      });
    case 'plan':
      return planCommand({
        dir: (values['dir'] as string | undefined) ?? process.cwd(),
        tld: (values['tld'] as string | undefined) ?? 'test',
        ...(values['name'] ? { name: values['name'] as string } : {}),
        ...(values['file'] ? { files: values['file'] as string[] } : {}),
        ...(values['profile'] ? { profiles: values['profile'] as string[] } : {}),
        ...(values['json'] ? { json: true } : {}),
        ...(values['no-cache'] ? { noCache: true } : {}),
      });
    default:
      process.stderr.write(`${red('unknown command')} "${cmd}"\n${dim('try: unport --help')}\n`);
      return 1;
  }
}

main(process.argv.slice(2))
  .then((code) => process.exit(code))
  .catch((err: unknown) => {
    process.stderr.write(`${red('error')} ${(err as Error).message}\n`);
    process.exit(1);
  });
