---
name: logf-preset
description: Write a logf preset. Use when the same kind of log needs the same filter again, or when the user asks for a preset.
---

# Write a logf preset

A preset is one `.mjs` file in `~/.pi/agent/logf-presets/` (or `$PI_LOGF_PRESETS_DIR`). The file name is the preset name. The name `survey` is reserved.

## Contract

```js
export const detect = /\berror TS\d+:/;   // Required. Tested on each line.

export default function run(lines, { stats, plot }) {
  // lines: array of [lineno, text], 1-based, ANSI codes removed.
  // Return a string (text output) or a JSON value.
}
```

`lines` holds the whole file. For multi-line items (continuation lines, a list under a header, a stack trace), use an index loop and read the lines after the match. Do not keep flags across loop iterations.

## Steps

1. Call `logf` with only `path` to see the log shape.
2. Write the filter as `code` and call `logf` with it. Do this again until the output is correct.
3. Add `detect`. Save the file to the preset directory.
4. The preset loads at the next session start or after `/reload`. To test it now, call `logf` with `script` set to the file path.

## Rules for detect

- Match a line that only this tool writes: anchor it, and include a fixed token (`TS\d+`, `error\[E\d{4}\]`, a tab).
- Do not match common words alone (`error`, `FAIL`, `warning`). A missed log falls back to survey. A wrong match gives a wrong summary that looks correct.
- `run()` must handle every form `detect` can match. If `detect` fires but `run()` finds nothing (e.g. a bare `error TS6053:` with no file location), the preset reports a confident-looking `0 errors` and survey never runs.
- More than one preset can match the same log. logf runs all of them.

## Rules for output

The agent that reads the output did not write the preset. Make the output clear without the source:

- Line 1: a summary with counts, for example `3 errors · 41 warnings (folded)`.
- Then the items, with file:line or the log line number.

## Example: tsc

```js
export const detect = /\berror TS\d+:/;

// Matches "a.ts(3,5): error TS2322: msg" and "a.ts:3:5 - error TS2322: msg".
const LOCATED = /^(.*?)[(:](\d+)[,:](\d+)\)?(?::| -) error (TS\d+): (.*)$/;
// Matches "error TS6053: msg" — global errors without a file location.
// Same pattern as detect plus groups, so run() gets each line detect matches.
const BARE = /\berror (TS\d+): (.*)$/;

export default function run(lines) {
  const errors = [];
  for (const [lineno, text] of lines) {
    const m = LOCATED.exec(text);
    if (m) errors.push(`${m[1]}:${m[2]}:${m[3]} ${m[4]} ${m[5]}`);
    else {
      const b = BARE.exec(text);
      if (b) errors.push(`L${lineno} ${b[1]} ${b[2]}`);
    }
  }
  const shown = errors.slice(0, 30);
  if (errors.length > 30) shown.push(`… ${errors.length - 30} more`);
  return [`${errors.length} errors`, ...shown].join('\n');
}
```
