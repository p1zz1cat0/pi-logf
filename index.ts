// Register the logf tool and format the results from the worker.

import { Type } from '@earendil-works/pi-ai';
import { DEFAULT_MAX_BYTES, DEFAULT_MAX_LINES, truncateHead, truncateTail, type ExtensionAPI } from '@earendil-works/pi-coding-agent';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, statSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Worker } from 'node:worker_threads';
import type { executeJob, Job, Preset } from './runner.ts';
import { workerEntry } from './worker-entry.ts';

const TIMEOUT_MS = 30000;
const PLOT_TIMEOUT_MS = 10000;
const MAX_RESULT_BYTES = 1024 * 1024;
const BIN_DIR = fileURLToPath(new URL('./bin/', import.meta.url));

type JobResult = Awaited<ReturnType<typeof executeJob>>;
type Section = JobResult['sections'][number];
type Options = {
  cwd?: string; presets?: Preset[]; presetsDir?: string; signal?: AbortSignal; timeoutMs?: number;
  maxResultBytes?: number; platform?: string; arch?: string;
};

function defaultPresetsDir() {
  return process.env.PI_LOGF_PRESETS_DIR || path.join(os.homedir(), '.pi', 'agent', 'logf-presets');
}

/** Presets that ship with this package. */
const BUNDLED_PRESETS_DIR = fileURLToPath(new URL('./preset/', import.meta.url));

/**
 * List the .mjs files in the preset directories. The name "survey" is reserved.
 * By default: the bundled presets, then the user directory. A user preset with the
 * same name replaces the bundled one.
 */
export function scanPresets(dirs: string | string[] = [BUNDLED_PRESETS_DIR, defaultPresetsDir()]): Preset[] {
  const byName = new Map<string, Preset>();
  for (const dir of [dirs].flat()) {
    let names: string[] = [];
    try {
      names = readdirSync(dir);
    } catch {}
    for (const f of names) {
      if (f.endsWith('.mjs') && f !== 'survey.mjs') byName.set(f.slice(0, -4), { name: f.slice(0, -4), path: path.join(dir, f) });
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

function writeTemp(data: string | Buffer, ext: string) {
  const dir = path.join(os.tmpdir(), 'pi-logf');
  mkdirSync(dir, { recursive: true });
  const file = path.join(dir, `${createHash('sha256').update(data).digest('hex').slice(0, 16)}.${ext}`);
  writeFileSync(file, data);
  return file;
}

/** Keep the head and the tail within Pi's limits. Write the full text to a temp file. */
function clip(text: string) {
  const all = truncateHead(text);
  if (!all.truncated) return { text, full: undefined };
  const full = writeTemp(text, 'txt');
  const half = { maxLines: DEFAULT_MAX_LINES / 2, maxBytes: DEFAULT_MAX_BYTES / 2 };
  const marker = `… [truncated: ${all.totalLines} lines, ${all.totalBytes} bytes; full output: ${full}] …`;
  return { text: `${truncateHead(text, half).content}\n${marker}\n${truncateTail(text, half).content}`, full };
}

function runWorker(job: Job, timeoutMs: number, signal?: AbortSignal) {
  return new Promise<JobResult>((resolve, reject) => {
    if (signal?.aborted) return reject(new Error('Aborted'));
    const worker = new Worker(workerEntry, {
      workerData: job,
      resourceLimits: { maxOldGenerationSizeMb: 512 },
    });
    const finish = (err: Error | null, data?: JobResult) => {
      clearTimeout(timer);
      signal?.removeEventListener('abort', onAbort);
      worker.terminate().catch(() => {});
      if (err) reject(err);
      else resolve(data!);
    };
    const onAbort = () => finish(new Error('Aborted'));
    const timer = setTimeout(() => finish(new Error(`logf worker timed out after ${timeoutMs / 1000}s.`)), timeoutMs);
    signal?.addEventListener('abort', onAbort, { once: true });
    worker.once('message', (msg) => finish(msg?.ok ? null : new Error(msg?.error ?? 'Unknown worker error.'), msg?.data));
    worker.once('error', (err) => finish(err));
    worker.once('exit', (code) => finish(new Error(`logf worker exited with code ${code}.`)));
  });
}

/** Render the plot payload with the bundled Go binary. Return null when this platform has none. */
async function renderPlot(payload: NonNullable<JobResult['plot']>, platform: string, arch: string) {
  const bin = path.join(BIN_DIR, `pi-logf-plot-${platform}-${arch}${platform === 'win32' ? '.exe' : ''}`);
  if (!existsSync(bin)) return null;
  return new Promise<Buffer>((resolve, reject) => {
    const child = spawn(bin, [], { timeout: PLOT_TIMEOUT_MS });
    const out: Buffer[] = [];
    const err: Buffer[] = [];
    child.stdout.on('data', (c) => out.push(c));
    child.stderr.on('data', (c) => err.push(c));
    child.on('error', reject);
    child.on('close', (code, sig) => code === 0
      ? resolve(Buffer.concat(out))
      : reject(new Error(`Plotter failed (${sig ?? code}): ${Buffer.concat(err).toString().trim()}`)));
    child.stdin.end(JSON.stringify(payload));
  });
}

function header(s: Section, forced: boolean, base: string, n: number) {
  if (s.name === 'survey') return `survey · ${base} · ${n} lines${s.span ? ` · ${s.span.first} → ${s.span.last}` : ''}`;
  if (s.name === 'script') return `script · ${base} · ${n} lines`;
  return forced ? `preset: ${s.name} · ${base} · ${n} lines` : `auto: ${s.name} · ${base} · ${n} lines (pass script to override)`;
}

/** Run one logf call end to end and return the Pi tool result. */
export async function executeLogf(params: { path: string; script?: string; code?: string; preset?: string }, options: Options = {}) {
  const cwd = options.cwd ?? process.cwd();
  if ([params.script, params.code, params.preset].filter((v) => v !== undefined).length > 1) {
    throw new Error('Pass at most one of script, code, or preset.');
  }
  const logPath = path.resolve(cwd, params.path);
  if (!statSync(logPath, { throwIfNoEntry: false })?.isFile()) throw new Error(`Not a readable file: ${params.path}`);
  const scriptPath = params.script === undefined ? undefined : path.resolve(cwd, params.script);
  if (scriptPath && !existsSync(scriptPath)) throw new Error(`Script file not found: ${params.script}`);

  const job = await runWorker({
    logPath, scriptPath, code: params.code, preset: params.preset,
    presets: options.presets ?? scanPresets(options.presetsDir),
  }, options.timeoutMs ?? TIMEOUT_MS, options.signal);

  const base = path.basename(logPath);
  let text = job.sections
    .map((s) => `${header(s, params.preset !== undefined, base, job.linesTotal)}${s.text === undefined ? (job.plot ? '' : '\nno output') : `\n${s.text}`}`)
    .join('\n\n');

  let plotPath: string | undefined;
  let png: Buffer | null = null;
  if (job.plot) {
    const platform = options.platform ?? process.platform;
    const arch = options.arch ?? process.arch;
    png = await renderPlot(job.plot, platform, arch);
    if (png) plotPath = writeTemp(png, 'png');
    text += png ? `\nplot ${plotPath}` : `\nplot unavailable on ${platform}-${arch}`;
  }

  const clipped = clip(text);
  let fullOutputPath = clipped.full;
  let result = job.result ?? null;
  const json = JSON.stringify(result);
  if (Buffer.byteLength(json) > (options.maxResultBytes ?? MAX_RESULT_BYTES)) {
    fullOutputPath ??= writeTemp(json, 'json');
    result = null;
  }

  const structuredContent = {
    source: params.path,
    lines_total: job.linesTotal,
    applied: job.applied,
    result,
    truncated: fullOutputPath !== undefined,
    ...(fullOutputPath && { full_output_path: fullOutputPath }),
    ...(plotPath && { plot_path: plotPath }),
  };
  const content: ({ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string })[] = [{ type: 'text', text: clipped.text }];
  if (png) content.push({ type: 'image', data: png.toString('base64'), mimeType: 'image/png' });
  return { content, details: structuredContent, structuredContent };
}

const outputSchema = Type.Object({
  source: Type.String(),
  lines_total: Type.Integer(),
  applied: Type.Array(Type.String()),
  result: Type.Any(),
  truncated: Type.Boolean(),
  full_output_path: Type.Optional(Type.String()),
  plot_path: Type.Optional(Type.String()),
});

function describe(presets: Preset[]) {
  const names = presets.length ? presets.map((p) => p.name).join(', ') : 'none installed';
  return 'Filter a log file without reading it into context. '
    + 'With only path: run each preset whose detect regex matches a line of the file; if none matches, run survey '
    + '(line templates with counts and the first line number of each). '
    + 'With script (file path) or code (module source): run `export default function run(lines, { stats, plot })`. '
    + 'lines is an array of [lineno, text], 1-based, ANSI codes removed. '
    + 'A string return is the text output. Any other return is JSON in structuredContent.result. '
    + `preset forces one preset by name, or "survey". Auto-detected presets: ${names}.`;
}

export default function (pi: ExtensionAPI) {
  let presets = scanPresets();
  const register = () => pi.registerTool({
    name: 'logf',
    label: 'logf',
    description: describe(presets),
    promptSnippet: 'Filter, survey, and plot log files with JS scripts or auto-detected presets',
    promptGuidelines: [
      'Use logf instead of reading large log files with read or bash. Call it with only path first to see the log shape, then write a script.',
      'stats(numbers) returns { n, min, p50, p90, p99, max, mean }. Percentiles are nearest-rank. Non-finite values are dropped; with none left, n is 0 and the rest are null.',
      'plot({ title, points: [[x, y], ...], time?, log?, marks? }) adds one panel, at most 6 per call. Pass raw points; logf downsamples and draws P50/P99 lines. time: true means x is epoch ms (use Date.parse). log: true uses a log y axis and drops y <= 0. marks are x positions drawn as red ticks. Panels share the x axis; do not mix time and non-time panels.',
    ],
    annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
    parameters: Type.Object({
      path: Type.String({ description: 'Log file path, absolute or relative to cwd.', maxLength: 4096 }),
      script: Type.Optional(Type.String({ description: 'Path to a .mjs filter script.', maxLength: 4096 })),
      code: Type.Optional(Type.String({ description: 'Filter script module source.' })),
      preset: Type.Optional(Type.String({ description: 'Force a preset by name, or "survey".' })),
    }, { additionalProperties: false }),
    outputSchema,
    async execute(_id, params, signal, _onUpdate, ctx) {
      return executeLogf(params, { cwd: ctx.cwd, presets, signal });
    },
  });
  register();
  pi.on('session_start', async () => {
    const next = scanPresets();
    const changed = next.map((p) => p.name).join() !== presets.map((p) => p.name).join();
    presets = next;
    if (changed) register();
  });
}
