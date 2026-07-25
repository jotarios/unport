/** Dev servers that reject unknown Host headers (DESIGN.md §4.12).
 *
 *  Vite, Angular, webpack-dev-server and friends allowlist the Host header as
 *  DNS-rebinding protection, so a real `*.test` hostname gets a 403 "Blocked
 *  request" until the developer edits the project's own config. unport handing
 *  a service a hostname it does not trust yet is exactly the friction unport
 *  exists to remove.
 *
 *  These servers all trust a loopback or IP Host by default — verified against
 *  Vite 4.5, which returns 200 for `localhost`, `127.0.0.1` and the container
 *  IP but 403 for `frontend.foo.test`. Traefik's Docker provider builds each
 *  backend URL from the container's IP, so routing with `passHostHeader: false`
 *  makes the hostname work with no project edit: the dev server simply never
 *  sees the `.test` name, only the IP it already accepts. */

import type { ComposeService } from '../compose/types.ts';

/** Container ports that are strongly specific to a host-checking dev server.
 *  Deliberately conservative: 3000/8000/8080 are used by countless plain apps
 *  that do NOT host-check, so guarding them would hide the real hostname from
 *  ordinary services. Ambiguous ports opt in with `x-unport.devServer: true`. */
const DEV_SERVER_PORTS = new Map<number, string>([
  [5173, 'the Vite dev-server default'],
  [4173, 'the Vite preview default'],
  [4200, 'the Angular dev-server default'],
  [4321, 'the Astro dev-server default'],
  [6006, 'the Storybook default'],
]);

export interface HostGuard {
  /** why unport decided this is a host-checking dev server */
  signals: string[];
}

/** Decide whether an HTTP service should be routed with the host guard.
 *  Pure and static: reads compose only, never probes, so the override stays
 *  deterministic regardless of what happens to be running. */
export function detectHostGuard(
  svc: ComposeService,
  containerPort: number,
): HostGuard | undefined {
  const x = svc['x-unport'];
  if (x?.devServer === false) return undefined; // explicit opt-out wins
  if (x?.devServer === true) return { signals: ['x-unport.devServer: true'] };

  const framework = DEV_SERVER_PORTS.get(containerPort);
  if (framework) return { signals: [`port ${containerPort} is ${framework}`] };

  return undefined;
}
