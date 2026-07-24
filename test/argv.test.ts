import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isDetached, shellJoin, splitCommand, splitPassthroughArgs } from '../src/core/argv.ts';
import { composeArgs } from '../src/commands/passthrough.ts';

test('splitCommand finds the command word after flags', () => {
  assert.deepEqual(splitCommand(['up', '-d']), { command: 'up', index: 0 });
  assert.deepEqual(splitCommand(['-C', 'proj', 'up']), { command: 'up', index: 2 });
  assert.deepEqual(splitCommand(['--json', 'plan']), { command: 'plan', index: 1 });
});

test('splitCommand does not mistake a flag value for the command', () => {
  // `--tld up` is pathological but the failure mode is silent and total:
  // dispatching on "up" here would run compose instead of plan.
  assert.equal(splitCommand(['--tld', 'up', 'plan']).command, 'plan');
  assert.equal(splitCommand(['--tld=up', 'plan']).command, 'plan');
});

test('splitCommand reports no command when there is none', () => {
  assert.equal(splitCommand(['--help']).command, undefined);
  assert.equal(splitCommand([]).command, undefined);
});

test('unknown flags and their values pass through to compose', () => {
  const a = splitPassthroughArgs(['-d', '--build', '--scale', 'worker=3', 'api']);
  assert.deepEqual(a.rest, ['-d', '--build', '--scale', 'worker=3', 'api']);
  assert.deepEqual(a.globals, []);
});

test('unport flags are consumed, not forwarded', () => {
  const a = splitPassthroughArgs(['--name', 'canals', '-C', '/tmp/x', '--tld', 'localhost', '-d']);
  assert.equal(a.name, 'canals');
  assert.equal(a.dir, '/tmp/x');
  assert.equal(a.tld, 'localhost');
  assert.deepEqual(a.rest, ['-d']);
});

test('inline values are accepted for every unport flag', () => {
  const a = splitPassthroughArgs(['--name=shop', '--file=a.yml', '--profile=dev', '-d']);
  assert.equal(a.name, 'shop');
  assert.deepEqual(a.files, ['a.yml']);
  assert.deepEqual(a.profiles, ['dev']);
  assert.deepEqual(a.rest, ['-d']);
});

test('compose global flags are routed to the pre-subcommand slot', () => {
  // `docker compose up --progress plain` is "unknown flag"; it has to sit
  // before the subcommand.
  const a = splitPassthroughArgs(['--progress', 'plain', '--compatibility', '-d']);
  assert.deepEqual(a.globals, ['--progress', 'plain', '--compatibility']);
  assert.deepEqual(a.rest, ['-d']);
});

test('-p is compose project name here, not unport --port', () => {
  const a = splitPassthroughArgs(['-p', 'other', '-d']);
  assert.equal(a.projectName, 'other');
  assert.deepEqual(a.rest, ['-d']);
});

test('-- forces the remainder through untouched', () => {
  const a = splitPassthroughArgs(['-d', '--', '--dry-run', '--name', 'not-ours']);
  assert.equal(a.dryRun, false);
  assert.equal(a.name, undefined);
  assert.deepEqual(a.rest, ['-d', '--dry-run', '--name', 'not-ours']);
});

test('detach is detected in every spelling compose accepts', () => {
  assert.equal(isDetached(['-d']), true);
  assert.equal(isDetached(['--detach']), true);
  assert.equal(isDetached(['-dV']), true);
  assert.equal(isDetached(['--build']), false);
  assert.equal(isDetached(['--dry-run']), false);
  assert.equal(isDetached(['-t', '5']), false);
});

test('composeArgs puts the override last so it wins the merge', () => {
  const args = composeArgs({
    verb: 'up',
    args: splitPassthroughArgs(['-d', '--build']),
    baseFiles: ['docker-compose.yml'],
    projectName: 'demo',
    withOverride: true,
  });
  assert.deepEqual(args, [
    'compose',
    '-f', 'docker-compose.yml',
    '-f', '.unport.override.yml',
    '-p', 'demo',
    'up', '-d', '--build',
  ]);
});

test('composeArgs omits the override when there is none to load', () => {
  const args = composeArgs({
    verb: 'down',
    args: splitPassthroughArgs([]),
    baseFiles: ['compose.yaml'],
    projectName: 'demo',
    withOverride: false,
  });
  assert.equal(args.includes('.unport.override.yml'), false);
  assert.equal(args.at(-1), 'down');
});

test('down targets the same project and files up did', () => {
  // The two commands share this builder precisely so a teardown cannot aim at
  // something other than what was started.
  const shape = (verb: string, rest: string[]) =>
    composeArgs({
      verb,
      args: splitPassthroughArgs(rest),
      baseFiles: ['compose.yaml'],
      projectName: 'demo',
      withOverride: true,
    }).slice(0, 6);
  assert.deepEqual(shape('up', ['-d']), shape('down', ['-v']));
});

test('composeArgs keeps globals before the subcommand and rest after', () => {
  const a = splitPassthroughArgs(['--profile', 'dev', '--progress', 'plain', '-d', 'api']);
  const args = composeArgs({
    verb: 'up',
    args: a,
    baseFiles: ['compose.yaml'],
    projectName: 'demo',
    withOverride: true,
  });
  const up = args.indexOf('up');
  assert.ok(args.indexOf('--profile') < up, 'profile is a global flag');
  assert.ok(args.indexOf('--progress') < up, 'progress is a global flag');
  assert.ok(args.indexOf('-d') > up, 'detach belongs to the subcommand');
  assert.equal(args.at(-1), 'api');
});

test('shellJoin quotes only what a shell would mangle', () => {
  assert.equal(shellJoin(['compose', '-f', 'a.yml']), 'compose -f a.yml');
  assert.equal(shellJoin(['--scale', 'w=3']), '--scale w=3');
  assert.equal(shellJoin(['-p', 'my project']), `-p 'my project'`);
});
