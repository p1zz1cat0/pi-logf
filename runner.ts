import { readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';
import { parentPort, workerData } from 'node:worker_threads';
import { createPlotCollector, stats } from './helpers.ts';
import { formatSurvey, runSurvey, type LogLines } from './survey.ts';

export type Preset = { name: string; path: string };
export type Job = { logPath: string; scriptPath?: string; code?: string; preset?: string; presets: Preset[] };

type Tools = { stats: typeof stats; plot: ReturnType<typeof createPlotCollector>['plot'] };
type Run = (lines: LogLines, tools: Tools) => unknown;
type Handler = { name: string; run: Run };
type Survey = ReturnType<typeof runSurvey>;
type Section = { name: string; text?: string; span?: Survey['span'] };

// Strip ANSI CSI, OSC, and 2-byte escape sequences.
const ANSI_RE = /\x1B(?:[@-Z\\-_]|\[[0-?]*[ -/]*[@-~]|\][^\x07\x1B]*(?:\x07|\x1B\\))/g;
const OWN_URL = new URL('./', import.meta.url).href;
const SURVEY = { name: 'survey', run: runSurvey, format: formatSurvey };

export function stripAnsi(text: string) {
  return text.includes('\x1B') ? text.replace(ANSI_RE, '') : text;
}

function cleanLine(line: string) {
  return stripAnsi(line.endsWith('\r') ? line.slice(0, -1) : line);
}

/** Load the whole file as lines. Handlers receive this array and may re-read or join it freely. */
export function loadLines(file: string): [number, string][] {
  const raw = readFileSync(file, 'utf8');
  if (!raw) return [];
  const parts = (raw.endsWith('\n') ? raw.slice(0, -1) : raw).split('\n');
  return parts.map((line, i) => [i + 1, cleanLine(line)]);
}

async function loadRun(url: string, label: string) {
  const mod: { default?: unknown; detect?: unknown } = await import(url);
  if (typeof mod.default !== 'function') {
    throw new Error(`${label} must export a default function run(lines, { stats, plot }).`);
  }
  return { run: mod.default as Run, detect: mod.detect };
}

async function pickHandlers({ scriptPath, code, preset, presets }: Job, lines: LogLines): Promise<Handler[]> {
  if (code !== undefined) {
    const url = `data:text/javascript;base64,${Buffer.from(code, 'utf8').toString('base64')}`;
    return [{ name: 'script', run: (await loadRun(url, 'code')).run }];
  }
  if (scriptPath) return [{ name: 'script', run: (await loadRun(pathToFileURL(scriptPath).href, scriptPath)).run }];
  if (preset === 'survey') return [SURVEY];

  const wanted = preset ? presets.filter((p) => p.name === preset) : presets;
  if (preset && wanted.length === 0) {
    throw new Error(`Unknown preset "${preset}". Available: ${[...presets.map((p) => p.name), 'survey'].join(', ')}.`);
  }
  const loaded: Handler[] = [];
  const pending = new Map<Handler, RegExp>();
  for (const p of wanted) {
    const { run, detect } = await loadRun(pathToFileURL(p.path).href, `preset:${p.name}`);
    const handler = { name: p.name, run };
    if (!preset) {
      if (!(detect instanceof RegExp)) throw new Error(`Preset "${p.name}" must export a RegExp named detect.`);
      pending.set(handler, detect);
    }
    loaded.push(handler);
  }

  // Stop the scan when every preset has a match.
  if (pending.size > 0) {
    for (const [, text] of lines) {
      for (const [handler, detect] of pending) {
        detect.lastIndex = 0;
        if (detect.test(text)) pending.delete(handler);
      }
      if (pending.size === 0) break;
    }
  }
  const matched = loaded.filter((handler) => !pending.has(handler));
  return matched.length > 0 ? matched : [SURVEY];
}

// Convert script results to JSON-safe values before sending them to the main thread.
export async function executeJob(job: Job) {
  const lines = loadLines(job.logPath);
  const handlers = await pickHandlers(job, lines);
  const { plot, buildPayload } = createPlotCollector();
  const sections: Section[] = [];
  const results: Record<string, unknown> = {};
  for (const handler of handlers) {
    const { name } = handler;
    const value = await handler.run(lines, { stats, plot });
    const isText = typeof value === 'string';
    const text = isText ? value : JSON.stringify(value);
    const result = isText ? value : text === undefined ? null : JSON.parse(text);
    if (handler === SURVEY) {
      const survey = value as Survey;
      sections.push({ name, text: SURVEY.format(survey), span: survey.span });
    } else {
      sections.push({ name, text });
    }
    results[name] = result;
  }
  return {
    applied: handlers.map((handler) => handler.name),
    linesTotal: lines.length,
    sections,
    result: handlers[0].name === 'script' ? results.script : results,
    plot: buildPayload(),
  };
}

/** Add the script location of the first stack frame outside this package. */
function describeError(err: unknown, label: string) {
  const message = err instanceof Error ? err.message : String(err);
  const stack = (err as { stack?: unknown } | null)?.stack;
  for (const m of String(stack ?? '').matchAll(/((?:data:text\/javascript|file:\/\/)[^\s)]*?):(\d+):(\d+)/g)) {
    if (!m[1].startsWith(OWN_URL)) return `${message} (${label}:${m[2]}:${m[3]})`;
  }
  return message;
}

const port = parentPort;
if (port && workerData) {
  const job: Job = workerData;
  const label = job.scriptPath ?? (job.code !== undefined ? 'code' : `preset:${job.preset ?? 'auto'}`);
  executeJob(job).then(
    (data) => port.postMessage({ ok: true, data }),
    (err) => port.postMessage({ ok: false, error: describeError(err, label) }),
  );
}
