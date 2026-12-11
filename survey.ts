export type LogLines = readonly [lineNumber: number, text: string][];
type Template = { template: string; count: number; first_line: number };

const MAX_TEMPLATES = 10000;
const TOP_TEMPLATES = 20;

const LEADING_TS_RE = /^\s*\[?(\d{4}-\d{2}-\d{2}[ T]\d{2}:\d{2}:\d{2}|\d{2}:\d{2}:\d{2})(?:[.,]\d+)?(?:Z|[+-]\d{2}:?\d{2})?\]?(?:\s+|$)/;
const UUID_RE = /\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi;
const IP_RE = /\b(?:\d{1,3}\.){3}\d{1,3}\b/g;
const HEX_RE = /(?:0x[0-9a-fA-F]{8,}\b|\b(?=[0-9a-fA-F]{8,}\b)(?=[0-9a-fA-F]*[a-fA-F])[0-9a-fA-F]+\b)/g;
const NUM_RE = /(?<!\w)\d+(?:\.\d+)?/g;

export function normalizeLine(text: string) {
  const timestamp = LEADING_TS_RE.exec(text);
  const ts = timestamp ? timestamp[1].replace('T', ' ') : null;
  const template = text.slice(timestamp?.[0].length ?? 0)
    .replace(UUID_RE, '<uuid>')
    .replace(IP_RE, '<ip>')
    .replace(HEX_RE, '<hex>')
    .replace(NUM_RE, '<num>')
    .trim();
  return { ts, template };
}

export function runSurvey(lines: LogLines) {
  const counts = new Map<string, Template>();
  let span: { first: string; last: string } | null = null;
  let overflow = 0;

  for (const [lineno, text] of lines) {
    const { ts, template } = normalizeLine(text);
    if (ts !== null) {
      span ??= { first: ts, last: ts };
      span.last = ts;
    }
    const existing = counts.get(template);
    if (existing) {
      existing.count += 1;
    } else if (counts.size < MAX_TEMPLATES) {
      counts.set(template, { template, count: 1, first_line: lineno });
    } else {
      // Count each overflow line as one template to limit memory use.
      overflow += 1;
    }
  }

  const sorted = Array.from(counts.values()).sort((a, b) => b.count - a.count || a.first_line - b.first_line);
  const tail = sorted.slice(TOP_TEMPLATES);

  return {
    span,
    templates: sorted.slice(0, TOP_TEMPLATES),
    other_templates: tail.length + overflow,
    other_lines: tail.reduce((total, item) => total + item.count, overflow),
  };
}

export function formatSurvey(result: ReturnType<typeof runSurvey>) {
  if (result.templates.length === 0) return 'no lines';
  const maxCountWidth = Math.max(...result.templates.map((t) => String(t.count).length));
  const maxLineWidth = Math.max(...result.templates.map((t) => `L${t.first_line}`.length));
  const out = [];
  for (const item of result.templates) {
    const countStr = `${String(item.count).padStart(maxCountWidth)}×`;
    const lineStr = `L${item.first_line}`.padEnd(maxLineWidth);
    out.push(`  ${countStr}  ${lineStr}  ${item.template}`);
  }
  if (result.other_templates > 0 || result.other_lines > 0) {
    out.push(`  … ${result.other_templates} more templates (${result.other_lines} lines)`);
  }
  return out.join('\n');
}
