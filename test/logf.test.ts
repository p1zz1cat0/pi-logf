import assert from 'node:assert/strict';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { buildPlotPayload, createPlotCollector, envelopeDownsample, stats } from '../helpers.ts';
import { stripAnsi, type Preset } from '../runner.ts';
import { formatSurvey, normalizeLine, runSurvey } from '../survey.ts';

// Load index.ts the way Pi does: through Pi's jiti, with Pi's aliases.
// PI_PACKAGE_PATH points at an installed @earendil-works/pi-coding-agent; default is the managed install.
const piHome = path.join(os.homedir(), '.pi', 'agent', 'install');
const piRoot = process.env.PI_PACKAGE_PATH ?? path.join(piHome, 'releases',
  readFileSync(path.join(piHome, 'current-version'), 'utf8').trim(), 'node_modules', '@earendil-works', 'pi-coding-agent');
const { createJiti } = await import(pathToFileURL(path.join(piRoot, '..', '..', 'jiti', 'lib', 'jiti.mjs')).href);
const jiti = createJiti(import.meta.url, { alias: {
  '@earendil-works/pi-coding-agent': path.join(piRoot, 'dist', 'index.js'),
  '@earendil-works/pi-ai': path.join(piRoot, 'dist', 'core', 'extensions', 'pi-ai-extension-view.js'),
} });
const { executeLogf, scanPresets } = await jiti.import(fileURLToPath(new URL('../index.ts', import.meta.url)));

function makeTempDir() {
  return mkdtempSync(path.join(os.tmpdir(), 'pi-logf-test-'));
}

describe('stats()', () => {
  it('handles empty and non-finite inputs', () => {
    assert.deepEqual(stats([]), { n: 0, min: null, p50: null, p90: null, p99: null, max: null, mean: null });
    assert.deepEqual(stats([NaN, Infinity, -Infinity]), { n: 0, min: null, p50: null, p90: null, p99: null, max: null, mean: null });
  });

  it('computes nearest-rank percentiles and ignores non-finite values', () => {
    const vals = [NaN, 10, 20, 30, 40, 50, 60, 70, 80, 90, 100, Infinity];
    const s = stats(vals);
    assert.equal(s.n, 10);
    assert.equal(s.min, 10);
    assert.equal(s.p50, 50);
    assert.equal(s.p90, 90);
    assert.equal(s.p99, 100);
    assert.equal(s.max, 100);
    assert.equal(s.mean, 55);
  });

  it('handles single element', () => {
    assert.deepEqual(stats([42]), { n: 1, min: 42, p50: 42, p90: 42, p99: 42, max: 42, mean: 42 });
  });
});

describe('plot() collector and envelope downsampling', () => {
  it('preserves single-point spikes during downsampling', () => {
    const points: [number, number][] = [];
    for (let i = 0; i < 10000; i++) {
      points.push([i, i === 5432 ? 9999 : i === 1234 ? -500 : 10]);
    }
    const env = envelopeDownsample(points, 0, 9999, 512);
    assert.ok(env.length <= 512);
    const maxObserved = Math.max(...env.map((b) => b[2]));
    const minObserved = Math.min(...env.map((b) => b[1]));
    assert.equal(maxObserved, 9999);
    assert.equal(minObserved, -500);
  });

  it('rejects more than 6 panels and mixed time modes', () => {
    const c = createPlotCollector();
    for (let i = 0; i < 6; i++) {
      c.plot({ title: `p${i}`, points: [[1, i]] });
    }
    assert.throws(() => c.plot({ title: 'p6', points: [[1, 6]] }), /at most 6 panels/);

    const c2 = createPlotCollector();
    c2.plot({ title: 'a', points: [[1, 1]], time: true });
    assert.throws(() => c2.plot({ title: 'b', points: [[2, 2]], time: false }), /mix time/);
  });

  it('aligns x-axis across panels', () => {
    const payload = buildPlotPayload([
      { title: 'a', points: [[10, 1], [20, 2]], log: false },
      { title: 'b', points: [[5, 3], [50, 4]], log: false },
    ], false, 16);
    assert.ok(payload);
    assert.equal(payload.min_x, 5);
    assert.equal(payload.max_x, 50);
  });
});

describe('survey', () => {
  it('normalizes timestamps, UUID, IP, hex, and numbers and aggregates templates', () => {
    const sample: [number, string][] = [
      [1, '2026-12-11 14:00:02 [INFO] req=550e8400-e29b-41d4-a716-446655440000 ip=10.0.1.22 key=deadbeef01 took 12ms'],
      [2, '2026-12-11 14:00:05 [INFO] req=123e4567-e89b-12d3-a456-426614174000 ip=192.168.0.1 key=cafebabe99 took 45ms'],
      [3, '2026-12-11 14:01:00 [ERROR] timeout after 5000ms'],
    ];
    const norm = normalizeLine(sample[0][1]);
    assert.equal(norm.ts, '2026-12-11 14:00:02');
    assert.equal(norm.template, '[INFO] req=<uuid> ip=<ip> key=<hex> took <num>ms');

    const res = runSurvey(sample);
    assert.deepEqual(res.span, { first: '2026-12-11 14:00:02', last: '2026-12-11 14:01:00' });
    assert.equal(res.templates.length, 2);
    assert.equal(res.templates[0].count, 2);
    assert.equal(res.templates[0].first_line, 1);
    assert.equal(res.templates[1].count, 1);
    assert.equal(res.templates[1].first_line, 3);
    assert.match(formatSurvey(res), /2×\s+L1/);
  });
});

describe('executeLogf end-to-end', () => {
  it('runs inline code, strips ANSI, and handles string/object/undefined returns', async () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'app.log');
      writeFileSync(logPath, '\x1b[32mtook 10ms\x1b[0m\n\x1b[31mtook 50ms\x1b[0m\n');

      const strRes = await executeLogf({
        path: logPath,
        code: `export default function run(lines, { stats }) {
          const vals = [];
          for (const [, s] of lines) {
            const m = s.match(/^took (\\d+)ms$/);
            if (m) vals.push(+m[1]);
          }
          const st = stats(vals);
          return 'p50=' + st.p50 + ' max=' + st.max;
        }`,
      });
      assert.equal(strRes.structuredContent.lines_total, 2);
      assert.deepEqual(strRes.structuredContent.applied, ['script']);
      assert.equal(strRes.structuredContent.result, 'p50=10 max=50');
      assert.match(strRes.content[0].text, /^script · app\.log · 2 lines\np50=10 max=50$/);

      const objRes = await executeLogf({
        path: logPath,
        code: `export default async function run(lines) {
          let count = 0;
          for (const _ of lines) count++;
          return { count };
        }`,
      });
      assert.deepEqual(objRes.structuredContent.result, { count: 2 });
      assert.match(objRes.content[0].text, /\{"count":2\}/);

      const emptyRes = await executeLogf({
        path: logPath,
        code: 'export default function run() {}',
      });
      assert.match(emptyRes.content[0].text, /no output/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reads lines again when a UTF-8 character spans two chunks', async () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'chunked.log');
      writeFileSync(logPath, 'a'.repeat(65535) + '猫\r\nlast');
      const res = await executeLogf({
        path: logPath,
        code: `export default function run(lines) {
          return { tail: [...lines].map(([n, text]) => [n, text.slice(-4)]), count: [...lines].length };
        }`,
      });
      assert.equal(res.structuredContent.lines_total, 2);
      assert.deepEqual(res.structuredContent.result, { tail: [[1, 'aaa猫'], [2, 'last']], count: 2 });
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('detects single and multiple presets anywhere in the file, and falls back to survey', async () => {
    const dir = makeTempDir();
    try {
      const presetsDir = path.join(dir, 'presets');
      writeFileSync(path.join(dir, 'mixed.log'), 'noise line\nanother line\nALPHA 10\nBETA 20\n');
      writeFileSync(path.join(dir, 'unknown.log'), '2026-12-11 10:00:00 hello 1\n2026-12-11 10:00:01 hello 2\n');
      writeFileSync(path.join(dir, 'empty.txt'), '');

      const fsMod = await import('node:fs');
      fsMod.mkdirSync(presetsDir);
      writeFileSync(path.join(dir, 'prefix.mjs'), 'export const prefix = await Promise.resolve("ALPHA ");');
      const alphaPath = path.join(presetsDir, 'alpha.mjs');
      writeFileSync(alphaPath, `
        import { prefix } from '../prefix.mjs';
        export const detect = new RegExp('^' + prefix);
        export default function run(lines) {
          let n = 0;
          for (const [, s] of lines) if (s.startsWith(prefix)) n++;
          return { alpha: n };
        }
      `);
      writeFileSync(path.join(presetsDir, 'beta.mjs'), `
        export const detect = /^BETA /;
        export default function run(lines) {
          let n = 0;
          for (const [, s] of lines) if (s.startsWith('BETA ')) n++;
          return 'beta=' + n;
        }
      `);

      assert.deepEqual(scanPresets(presetsDir).map((p: Preset) => p.name), ['alpha', 'beta']);

      const multi = await executeLogf({ path: path.join(dir, 'mixed.log') }, { presetsDir });
      assert.deepEqual(multi.structuredContent.applied, ['alpha', 'beta']);
      assert.deepEqual(multi.structuredContent.result, { alpha: { alpha: 1 }, beta: 'beta=1' });
      assert.match(multi.content[0].text, /auto: alpha · mixed\.log · 4 lines/);

      const explicit = await executeLogf({ path: path.join(dir, 'mixed.log'), script: alphaPath }, { presetsDir });
      assert.deepEqual(explicit.structuredContent.applied, ['script']);
      assert.deepEqual(explicit.structuredContent.result, { alpha: 1 });
      assert.match(multi.content[0].text, /auto: beta · mixed\.log · 4 lines/);

      const fallback = await executeLogf({ path: path.join(dir, 'unknown.log') }, { presetsDir });
      assert.deepEqual(fallback.structuredContent.applied, ['survey']);
      assert.equal(fallback.structuredContent.result.survey.templates[0].count, 2);
      assert.match(fallback.content[0].text, /^survey · unknown\.log · 2 lines · 2026-12-11 10:00:00 → 2026-12-11 10:00:01/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('auto-detects the shipped tsc preset in plain, pretty, and bare forms', async () => {
    const dir = makeTempDir();
    try {
      const presetDir = fileURLToPath(new URL('../preset', import.meta.url));
      const logPath = path.join(dir, 'tsc.log');
      writeFileSync(logPath, [
        'noise line',
        "src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.",
        "src/b.ts:10:3 - error TS2345: Argument of type 'number' is not assignable to parameter of type 'string'.",
        "  Types of parameters 'x' are incompatible.",
        "error TS6053: File 'empty.ts' not found.",
        '  The file is in the program because:',
        '    Root file specified for compilation',
        '',
        '2 const y = missingThing;',
        '      ~~~~~~~~~~~~',
        '',
      ].join('\n'));

      const res = await executeLogf({ path: logPath }, { presetsDir: presetDir });
      assert.deepEqual(res.structuredContent.applied, ['tsc']);
      assert.match(res.content[0].text, /^auto: tsc · tsc\.log · 10 lines \(pass script to override\)\n3 errors · 2 files$/m);
      assert.match(res.content[0].text, /src\/a\.ts:3:5 TS2322 Type 'string' is not assignable to type 'number'\./);
      assert.match(res.content[0].text, /src\/b\.ts:10:3 TS2345 Argument of type 'number' is not assignable to parameter of type 'string'\. Types of parameters 'x' are incompatible\./);
      assert.match(res.content[0].text, /L5 TS6053 File 'empty\.ts' not found\. The file is in the program because: Root file specified for compilation/);
      assert.doesNotMatch(res.content[0].text, /missingThing|~~~~/);

      const manyPath = path.join(dir, 'many.log');
      writeFileSync(manyPath, Array.from({ length: 35 }, (_, i) => `src/a.ts(${i + 1},1): error TS2322: msg ${i + 1}`).join('\n') + '\n');
      const many = await executeLogf({ path: manyPath }, { presetsDir: presetDir });
      assert.match(many.content[0].text, /35 errors · 1 file\n/);
      assert.match(many.content[0].text, /… 5 more$/m);
      assert.doesNotMatch(many.content[0].text, /msg 31\b/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('truncates large text output and spills >1MiB structured results to temp files', async () => {
    const big = makeTempDir();
    const logPath0 = path.join(big, 'x.log');
    writeFileSync(logPath0, 'x\n');
    const tr = await executeLogf({
      path: logPath0,
      code: 'export default () => Array.from({ length: 2500 }, (_, i) => `line-${i}`).join("\\n")',
    });
    const full = tr.structuredContent.full_output_path;
    assert.equal(tr.structuredContent.truncated, true);
    assert.ok(full && existsSync(full));
    assert.match(readFileSync(full, 'utf8'), /^script · x\.log · 1 lines\nline-0\n[\s\S]*line-2499$/);
    assert.match(tr.content[0].text, /^script · x\.log · 1 lines\nline-0\n/);
    assert.match(tr.content[0].text, /\[truncated: 2501 lines/);
    assert.match(tr.content[0].text, /line-2499$/);
    rmSync(big, { recursive: true, force: true });

    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'small.log');
      writeFileSync(logPath, 'ok\n');
      const res = await executeLogf(
        {
          path: logPath,
          code: 'export default function run() { return { blob: "x".repeat(2048) }; }',
        },
        { maxResultBytes: 512 },
      );
      assert.equal(res.structuredContent.truncated, true);
      assert.equal(res.structuredContent.result, null);
      assert.ok(res.structuredContent.full_output_path && existsSync(res.structuredContent.full_output_path));
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('terminates timed-out workers and rejects conflicting parameters', async () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'a.log');
      writeFileSync(logPath, 'hello\n');
      await assert.rejects(
        () => executeLogf({ path: logPath, code: 'export default function(){}', preset: 'survey' }),
        /at most one/,
      );
      await assert.rejects(
        () => executeLogf(
          { path: logPath, code: 'export default function run() { while (true) {} }' },
          { timeoutMs: 250 },
        ),
        /timed out/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('renders PNG plots via Go binary and degrades gracefully on unsupported platforms', async () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'lat.log');
      writeFileSync(logPath, 'took 10ms\ntook 250ms\ntook 12ms\n');
      const code = `export default function run(lines, { stats, plot }) {
        const pts = [];
        for (const [n, s] of lines) {
          const m = s.match(/took (\\d+)ms/);
          if (m) pts.push([n, +m[1]]);
        }
        plot({ title: 'latency_ms', points: pts, log: true, marks: [2] });
        const st = stats(pts.map(p => p[1]));
        return 'n=' + st.n;
      }`;

      const res = await executeLogf({ path: logPath, code });
      assert.equal(res.content.length, 2);
      assert.equal(res.content[1].type, 'image');
      assert.equal(res.content[1].mimeType, 'image/png');
      assert.ok(res.structuredContent.plot_path && existsSync(res.structuredContent.plot_path));
      const pngBytes = readFileSync(res.structuredContent.plot_path);
      assert.deepEqual(pngBytes.subarray(0, 8), Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]));

      const fallback = await executeLogf({ path: logPath, code }, { platform: 'plan9', arch: 'mips' });
      assert.equal(fallback.content.length, 1);
      assert.match(fallback.content[0].text, /plot unavailable on plan9-mips/);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('reports script errors at the script line, not at helper lines', async () => {
    const dir = makeTempDir();
    try {
      const logPath = path.join(dir, 'a.log');
      writeFileSync(logPath, 'hello\n');
      await assert.rejects(
        () => executeLogf({ path: logPath, code: 'export default function run(lines, { plot }) {\n  plot({ title: "" });\n}' }),
        /non-empty string title\. \(code:2:3\)/,
      );
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it('strips ANSI sequences cleanly', () => {
    assert.equal(stripAnsi('\x1b[1;31mERR\x1b[0m ok'), 'ERR ok');
  });
});
