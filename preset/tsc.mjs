// tsc preset for logf. See skills/logf-preset/SKILL.md for the contract.
export const detect = /\berror TS\d+:/;

// Matches "a.ts(3,5): error TS2322: msg" and "a.ts:3:5 - error TS2322: msg".
// A runner can write a prefix first: "web:typecheck: ", "[0] ", "web-1  | ".
// Group 1 is that prefix: all text up to the last whitespace before the path.
// Limit: a path that contains a space loses the part before the space.
const LOCATED = /^(.*\s)?(\S+?)[(:](\d+)[,:](\d+)\)?(?::| -) error (TS\d+): (.*)$/;
// Matches "error TS6053: msg" — global errors without a file location.
// This is detect plus groups, so each line that detect matches gives an error.
const BARE = /\berror (TS\d+): (.*)$/;
// Elaboration lines are indented and directly follow the error, in plain and
// pretty mode. They have the same prefix as the error line.
const CONTINUATION = /^ {2,}(\S.*)$/;
// tsc --watch writes a new full error list on each compilation.
// Keep only the last compilation.
const WATCH_START = /Starting compilation in watch mode|File change detected/;

export default function run(lines) {
  const errors = [];
  for (let i = lines.findLastIndex(([, t]) => WATCH_START.test(t)) + 1; i < lines.length; i++) {
    const [lineno, text] = lines[i];
    const m = LOCATED.exec(text);
    const b = m ? null : BARE.exec(text);
    if (!m && !b) continue;
    const e = m
      ? { where: `${m[2]}:${m[3]}:${m[4]}`, file: m[2], code: m[5], msg: m[6] }
      : { where: `L${lineno}`, file: null, code: b[1], msg: b[2] };
    const prefix = m ? (m[1] ?? '') : text.slice(0, b.index);
    // Attach the elaboration lines. A blank line, a snippet, or a "~~~" underline ends them.
    for (let c; i + 1 < lines.length; i++) {
      const next = lines[i + 1][1];
      if (BARE.test(next) || !next.startsWith(prefix)) break;
      if (!(c = CONTINUATION.exec(next.slice(prefix.length))) || c[1].startsWith('~')) break;
      e.msg += ` ${c[1].trim()}`;
    }
    errors.push(e);
  }
  const files = new Set(errors.filter((e) => e.file !== null).map((e) => e.file));
  const noun = (n) => (n === 1 ? '' : 's');
  const summary = files.size ? `${errors.length} error${noun(errors.length)} · ${files.size} file${noun(files.size)}` : `${errors.length} error${noun(errors.length)}`;
  const shown = errors.slice(0, 30).map((e) => `${e.where} ${e.code} ${e.msg}`);
  if (errors.length > 30) shown.push(`… ${errors.length - 30} more`);
  return [summary, ...shown].join('\n');
}
