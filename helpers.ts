type Point = [x: number, y: number];
type Panel = { title: string; points: Point[]; log: boolean; marks?: number[] };
type PlotOptions = Partial<Panel> & { time?: boolean };
type Bucket = { sumX: number; minY: number; maxY: number; sumY: number; count: number };

const MAX_PANELS = 6;
const PLOT_WIDTH = 512;

// Use nearest-rank percentiles.
export function stats(values: unknown) {
  if (!Array.isArray(values)) throw new TypeError('stats() requires an array of numbers.');
  const sorted = values.filter((x) => typeof x === 'number' && Number.isFinite(x)).sort((a, b) => a - b);
  const n = sorted.length;
  if (n === 0) return { n: 0, min: null, p50: null, p90: null, p99: null, max: null, mean: null };
  const rank = (fraction: number) => sorted[Math.ceil(fraction * n) - 1];
  return {
    n,
    min: sorted[0],
    p50: rank(0.5),
    p90: rank(0.9),
    p99: rank(0.99),
    max: sorted[n - 1],
    mean: sorted.reduce((sum, value) => sum + value, 0) / n,
  };
}

export function createPlotCollector() {
  const panels: (Panel & { time: boolean })[] = [];
  function plot({ title, points, time = false, log = false, marks = [] }: PlotOptions = {}) {
    if (panels.length >= MAX_PANELS) throw new Error(`plot() supports at most ${MAX_PANELS} panels per call.`);
    if (typeof title !== 'string' || !title.trim()) throw new TypeError('plot() requires a non-empty string title.');
    if (typeof time !== 'boolean' || typeof log !== 'boolean') throw new TypeError('plot() time and log must be booleans.');
    if (!Array.isArray(points) || !Array.isArray(marks)) throw new TypeError('plot() points and marks must be arrays.');
    if (panels.length > 0 && panels[0].time !== time) throw new Error('plot() cannot mix time: true and time: false panels in one call.');
    points.forEach((p, i) => {
      if (!Array.isArray(p) || typeof p[0] !== 'number' || typeof p[1] !== 'number') {
        throw new TypeError(`plot() point at index ${i} must be a [number, number] pair.`);
      }
    });
    if (marks.some((m) => typeof m !== 'number')) throw new TypeError('plot() marks must be numbers.');
    panels.push({
      title: title.trim(),
      time,
      log,
      points: points.filter(([x, y]) => Number.isFinite(x) && Number.isFinite(y) && (!log || y > 0)),
      marks: marks.filter(Number.isFinite),
    });
  }
  return { plot, buildPayload: () => buildPlotPayload(panels, panels[0]?.time ?? false) };
}

// Use the same x range for all panels.
export function buildPlotPayload(panels: Panel[], time = false, width = PLOT_WIDTH) {
  if (panels.length === 0) return null;
  let minX = Infinity;
  let maxX = -Infinity;
  for (const panel of panels) {
    for (const [x] of panel.points) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
    for (const x of panel.marks ?? []) {
      minX = Math.min(minX, x);
      maxX = Math.max(maxX, x);
    }
  }
  if (!Number.isFinite(minX)) [minX, maxX] = [0, 1];
  if (minX === maxX) [minX, maxX] = [minX - 1, maxX + 1];
  return {
    width,
    time,
    min_x: minX,
    max_x: maxX,
    panels: panels.map((panel) => {
      const { p50, p99 } = stats(panel.points.map((point) => point[1]));
      return {
        title: panel.title,
        log: panel.log,
        env: envelopeDownsample(panel.points, minX, maxX, width),
        p50,
        p99,
        marks: panel.marks ?? [],
      };
    }),
  };
}

// Keep the minimum and maximum y values in each column to show spikes.
export function envelopeDownsample(points: Point[], minX: number, maxX: number, width = PLOT_WIDTH) {
  const span = maxX - minX || 1;
  const buckets = new Array<Bucket | undefined>(width);
  for (const [x, y] of points) {
    const col = Math.min(width - 1, Math.max(0, Math.floor(((x - minX) / span) * width)));
    const bucket = buckets[col] ??= { sumX: 0, minY: y, maxY: y, sumY: 0, count: 0 };
    bucket.sumX += x;
    bucket.sumY += y;
    bucket.count += 1;
    if (y < bucket.minY) bucket.minY = y;
    if (y > bucket.maxY) bucket.maxY = y;
  }
  return buckets
    .filter((bucket) => bucket !== undefined)
    .map(({ sumX, minY, maxY, sumY, count }) => [sumX / count, minY, maxY, sumY / count]);
}
