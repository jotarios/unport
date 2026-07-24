import { styleText } from 'node:util';

type Style = Parameters<typeof styleText>[0];

const enabled = (): boolean =>
  process.env['NO_COLOR'] === undefined &&
  process.env['TERM'] !== 'dumb' &&
  Boolean(process.stdout.isTTY);

const paint = (style: Style, s: string): string => (enabled() ? styleText(style, s) : s);

export const dim = (s: string): string => paint('dim', s);
export const bold = (s: string): string => paint('bold', s);
export const green = (s: string): string => paint('green', s);
export const cyan = (s: string): string => paint('cyan', s);
export const yellow = (s: string): string => paint('yellow', s);
export const red = (s: string): string => paint('red', s);
export const blue = (s: string): string => paint('blue', s);

/** Visible width, ignoring ANSI escapes, for column alignment. */
// eslint-disable-next-line no-control-regex
const ANSI = /\[[0-9;]*m/g;
export const width = (s: string): number => s.replace(ANSI, '').length;
export const pad = (s: string, n: number): string => s + ' '.repeat(Math.max(0, n - width(s)));
