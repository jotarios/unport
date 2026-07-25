/** The line writers every command shares.
 *
 *  Kept out of fmt.ts so that module stays pure string→string; this one owns
 *  the output streams. `out` and `emit` both write stdout — the split is
 *  intent, not mechanics: `out` is human banner text, `emit` is the
 *  machine-readable payload a script captures with `curl $(unport url api)`.
 *  `err` is stderr, where diagnostics go so command substitution never
 *  swallows them. */

export const out = (s = ''): void => void process.stdout.write(`${s}\n`);
export const err = (s = ''): void => void process.stderr.write(`${s}\n`);

/** The bare payload to stdout, for scripting. Same stream as `out`, different
 *  intent — keep the name so call sites say which they mean. */
export const emit = (s: string): void => void process.stdout.write(`${s}\n`);
