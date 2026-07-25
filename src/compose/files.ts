/** The compose filenames Docker Compose loads by default, in discovery order.
 *
 *  One source of truth, in the compose layer so both sides can import *down*
 *  into it: `resolve.ts` keys its cache on all of them (plus `.env`), and
 *  `commands/compose-files.ts` discovers them on disk. Keeping two copies in
 *  sync was a standing hazard — add a compose default and you had to remember
 *  both places. */

export const COMPOSE_PRIMARY = [
  'compose.yaml',
  'compose.yml',
  'docker-compose.yaml',
  'docker-compose.yml',
] as const;

export const COMPOSE_OVERRIDES = [
  'compose.override.yaml',
  'compose.override.yml',
  'docker-compose.override.yaml',
  'docker-compose.override.yml',
] as const;
