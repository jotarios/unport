/** Detect when unport's answer has stopped matching reality (§4.11).
 *
 *  The override is generated once and then goes stale on its own: nothing in
 *  the developer's loop re-runs unport. They edit `docker-compose.yml`, run
 *  `docker compose up`, and compose merges a months-old override without
 *  complaint. Every command that reports an address has to assume its own
 *  output might be wrong and check.
 *
 *  The rules are pure — the callers do the IO and hand in what they found — so
 *  each one is directly testable without a Docker daemon. */

import { dim, yellow } from '../util/fmt.ts';

export type Drift =
  /** the directory was never linked, so nothing is routed at all */
  | { kind: 'unlinked' }
  /** a compose input is newer than the override generated from it */
  | { kind: 'stale'; files: string[] }
  /** compose now derives a different project name than the override records */
  | { kind: 'renamed'; was: string; now: string }
  /** the plan and the running containers disagree about what is served */
  | { kind: 'divergent'; unserved: string[]; orphaned: string[] };

export interface FileTimes {
  /** mtime of the generated override, absent when there is none */
  generated?: number | undefined;
  /** compose inputs and their mtimes, as the caller found them */
  sources: ReadonlyArray<{ file: string; mtime: number }>;
}

/** Is the override older than the files it was generated from?
 *
 *  `.env` is deliberately not a source even though compose reads it: `link`
 *  writes the override first and `.env` second, so `.env` is always the newer
 *  file and every check would report drift forever. */
export function fileDrift(times: FileTimes): Drift | undefined {
  if (times.generated === undefined) return { kind: 'unlinked' };
  const newer = times.sources
    .filter((s) => s.mtime > times.generated!)
    .map((s) => s.file)
    .sort();
  return newer.length > 0 ? { kind: 'stale', files: newer } : undefined;
}

/** Did the project identity move out from under the override?
 *
 *  Renaming a directory is enough: compose derives the project name from it, so
 *  every container started before the rename keeps the old name and nothing
 *  that resolves the directory can find them again. */
export function identityDrift(
  linked: string | undefined,
  current: string,
): Drift | undefined {
  if (!linked || linked === current) return undefined;
  return { kind: 'renamed', was: linked, now: current };
}

/** Do the addresses in the plan match the ones the running containers
 *  advertise?
 *
 *  The strongest check, and the only one that catches every cause at once: the
 *  routing labels are on the containers, so this compares intent against fact
 *  rather than against a proxy for it. Only meaningful while something is
 *  running — with nothing up there is nothing to disagree with, which is not
 *  the same as agreement. */
export function routeDrift(
  planned: readonly string[],
  live: readonly string[],
  anythingRunning: boolean,
): Drift | undefined {
  if (!anythingRunning) return undefined;
  const liveSet = new Set(live);
  const planSet = new Set(planned);
  const unserved = planned.filter((a) => !liveSet.has(a)).sort();
  const orphaned = live.filter((a) => !planSet.has(a)).sort();
  if (unserved.length === 0 && orphaned.length === 0) return undefined;
  return { kind: 'divergent', unserved, orphaned };
}

/** Worst-first, because the first line is the one that gets read.
 *
 *  `divergent` outranks its own causes: it is the case where a command prints
 *  an address that nothing answers on, which is the failure the user actually
 *  hits. `unlinked` outranks `stale` — there is no override to be stale. */
const RANK: Record<Drift['kind'], number> = {
  divergent: 0,
  renamed: 1,
  unlinked: 2,
  stale: 3,
};

export const rank = (drifts: readonly Drift[]): Drift[] =>
  [...drifts].sort((a, b) => RANK[a.kind] - RANK[b.kind]);

/** One line, plus the command that fixes it. */
export function describe(d: Drift): { message: string; fix: string } {
  switch (d.kind) {
    case 'unlinked':
      return {
        message: 'this project is not linked, so nothing is routed',
        fix: 'unport link',
      };
    case 'stale':
      return {
        message: `${d.files.join(', ')} changed since the override was generated`,
        fix: 'unport link',
      };
    case 'renamed':
      return {
        message: `linked as "${d.was}", but this directory now resolves to "${d.now}" — the running containers are under the old name`,
        fix: `unport link   (containers already up: docker compose -p ${d.was} down)`,
      };
    case 'divergent': {
      const parts: string[] = [];
      if (d.unserved.length) parts.push(`${d.unserved.join(', ')} ${d.unserved.length === 1 ? 'is' : 'are'} not served by any running container`);
      if (d.orphaned.length) parts.push(`${d.orphaned.join(', ')} ${d.orphaned.length === 1 ? 'is' : 'are'} being served but no longer planned`);
      return {
        message: parts.join('; '),
        fix: 'unport link && docker compose up -d',
      };
    }
  }
}

/** Does this drift mean the address is wrong *now*, as opposed to soon?
 *
 *  `stale` is advisory: a compose file was touched, which may or may not have
 *  changed any route. Refusing to open a working URL over it would be wrong,
 *  and would train people to reach for `--force` by reflex — at which point the
 *  checks that do matter stop being read. */
export const blocks = (d: Drift): boolean => d.kind !== 'stale';

/** Rendered for stderr. The address itself still goes to stdout — refusing to
 *  answer would break `curl $(unport url api)` to prevent a problem the user
 *  can see for themselves (§4.11). */
export const driftLines = (drifts: readonly Drift[]): string[] =>
  rank(drifts).flatMap((d) => {
    const { message, fix } = describe(d);
    return [`${yellow('!')} ${message}`, dim(`    ${fix}`)];
  });
