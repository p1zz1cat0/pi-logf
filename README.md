# pi-logf

English | [简体中文](README.zh-CN.md)

Lightweight log summaries for Pi.

## Install

```sh
pi install npm:pi-logf
```

In a session that's already running, run `/reload` once and it's ready to use.


## How it summarizes logs

### 1. Presets

When you pass only `path`, `logf` first checks whether one of its presets matches the log:

- logf ships with three built-in presets (`go`, `tsc`, `xcodebuild`). They pick out compile errors, failing tests, assertion locations, or the first site of a panic, fold away walls of passing output, file paths and repeated noise, and squeeze the whole thing down to a few lines.
- Fallback (`survey`): if nothing matches, logf normalizes timestamps, UUIDs, IPs, hex strings and numbers into line templates, sorts them by frequency, and notes the time span of the whole log and the line where each template first appears, so the agent can get the rough shape first and then decide where to dig in.

You can also pass `preset: "go"` or `preset: "survey"` to pick a preset directly.

### 2. A few lines of script

The agent can pass some `code` (or a `script` file path) to filter however it needs:

```js
export default function run(lines) {
  const errors = lines.filter(([, text]) => text.includes('ERROR'));
  return {
    total: errors.length,
    lastFive: errors.slice(-5),
  };
}
```

`lines` is an in-memory array of `[lineNumber, text]` pairs. A returned string is shown as plain text; a returned object goes into the structured `result`.

If the output runs too long, that's fine: `logf` keeps the head and tail and saves the full result to a temp file (reported to the agent as `full_output_path`), so it won't blow up the context.

### 3. Plots and stats

Errors and repeated lines are easy to compress into a few lines of text. Time series of `(timestamp, value)` such as latency, memory, QPS or animation frames are not: summary numbers hide the details, and reading hundreds or thousands of samples eats context and forces the agent to picture the graph in its head.

For these, `{ plot, stats }` in the second argument turns the whole series into a small PNG and a set of percentiles for the agent.

```js
export default function run(lines, { stats, plot }) {
  const points = [];
  const errors = [];
  for (const [, text] of lines) {
    const m = /^(\S+)\s+latency=(\d+(?:\.\d+)?)ms/.exec(text);
    if (m) points.push([Date.parse(m[1]), Number(m[2])]);
    const e = /^(\S+)\s+ERROR\b/.exec(text);
    if (e) errors.push(Date.parse(e[1]));
  }
  plot({ title: 'latency (ms)', time: true, points, marks: errors });
  return stats(points.map(([, v]) => v));
}
```

- **`plot({ title, points, time?, log?, marks? })`**: `time: true` treats the x-axis as Unix millisecond timestamps and lays out the ticks accordingly. Each call can stack up to 6 panels sharing one x-axis (for example, latency and memory lined up together), and `marks` puts small red dots along the bottom where errors happened. The plotter downsamples with an envelope and draws P50 / P99 reference lines automatically (for very wide ranges you can turn on `log: true` for a log-scale y-axis).
- **`stats(numbers)`**: computes the sample count `n`, min, `p50`, `p90`, `p99`, max and mean, skipping any non-finite values that slip in.

## Build your own presets

For log formats you deal with often, you can write a preset ahead of time and put it in `~/.pi/agent/logf-presets/` (or point `PI_LOGF_PRESETS_DIR` at another directory). Next time that format shows up, it takes over automatically.

The file name is the preset name (`survey` is reserved), and a preset with the same name as a built-in one overrides it. The repo also includes a [`logf-preset`](skills/logf-preset/SKILL.md) skill; once Pi has read it, it can write new presets for you too.
