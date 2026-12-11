// Xcodebuild preset for logf. See skills/logf-preset/SKILL.md for the contract.
// detect stays conservative: only lines xcodebuild itself writes. A missed
// log falls back to survey; a wrong match gives a wrong summary.
export const detect = /^(?:\*\* (?:BUILD|TEST) (?:FAILED|SUCCEEDED) \*\*|Undefined symbols? (?:for architecture \S+:|:)|ld: symbol\(s\) not found|Test Case '[^']+' failed|The following build commands failed:|Failing tests:)/;

// Compiler diagnostics: "a.swift:9:13: error: msg", "a.c:10: warning: msg",
// "<unknown>:0: error: msg". Swift, Clang, and ObjC all use this shape.
// Project errors have no line: "/a/My App/App.xcodeproj: error: Signing for…".
const DIAG = /^(.+?)(?::(\d+)(?::(\d+))?)?: (error|warning|fatal error): (.*)$/;
// Swift Testing: "✘ Test f() recorded an issue with 1 argument n → 3 at a.swift:4:52: msg".
// Some of these lines start with a zero-width space (U+200B).
const ST_ISSUE = /^​*✘ Test (.+?) recorded an issue(?: with (.+?))? at (\S+):(\d+):(\d+): (.*)$/;
// A crash in a test: "Swift/ContiguousArrayBuffer.swift:692: Fatal error: Index out of range".
// The same text comes again after a timestamp; \S+ does not match that copy.
const CRASH = /^(\S+):(\d+): Fatal error: (.*)$/;
const CASE_START = /^Test Case '(.+)' started\.$/;
// Bare errors without a location, e.g. signing errors from xcodebuild itself.
// Not in detect (too generic alone); collected once another anchor matched.
const BARE = /^error: (.+)$/;
const STATUS = /^\*\* (BUILD|TEST) (FAILED|SUCCEEDED) \*\*$/;
const UNDEF_ARCH = /^Undefined symbols for architecture (\S+):$/;
const UNDEF_ONE = /^Undefined symbol: (.+)$/;
const LD_END = /^ld: symbol\(s\) not found(?: for architecture (\S+))?$/;
// Xcode can write a prefix first: "/a/Package.swift: LibTests: clang: error: …".
const CLANG_LINK = /(?:^|: )clang: error: linker command failed/;
const FAILED_HEADER = /^The following build commands failed:$/;
const FAILED_END = /^\((\d+) failures?\)$/;
const TEST_CASE = /^Test Case '(.+)' failed/;
// Swift Testing result line. `swift test` has no "Failing tests:" list, so count these too.
const ST_FAIL = /^​*✘ Test (?!run with )(.+?) (?:with \d+ test cases )?failed after/;
const FAILING_HEADER = /^Failing tests:$/;
const TARGET_SUFFIX = /\s\(in target '([^']+)' from project '([^']+)'\)$/;

const MAX_ITEMS = 30;
const MAX_COMMANDS = 10;
const noun = (n, word) => `${n} ${word}${n === 1 ? '' : 's'}`;

function formatCommand(text) {
  const m = TARGET_SUFFIX.exec(text);
  const head = m ? text.slice(0, m.index) : text;
  const short = head.length > 120 ? `${head.slice(0, 117)}…` : head;
  return m ? `${short} [${m[1]} / ${m[2]}]` : short;
}

// Return the index of the first line at or after i that fails test.
function skipWhile(lines, i, test) {
  while (i < lines.length && test(lines[i][1])) i += 1;
  return i;
}

const indented = (t) => /^\s/.test(t) && t.trim() !== '';

export default function run(lines) {
  // Diagnostics keyed by where+level+message: xcodebuild repeats each one
  // per architecture/target, so count repeats instead of listing them again.
  const diags = new Map();
  const linker = [];
  const testCases = [];
  const failingTests = [];
  const commands = [];
  let status = null;
  let rawDiags = 0;

  const addDiag = (level, where, msg) => {
    rawDiags += 1;
    const key = `${level} ${where} ${msg}`;
    const hit = diags.get(key);
    if (hit) hit.count += 1;
    else diags.set(key, { level, where, msg, count: 1 });
  };

  for (let i = 0; i < lines.length; i++) {
    const [lineno, text] = lines[i];
    let m;
    if ((m = STATUS.exec(text))) { status = `${m[1]} ${m[2]}`; continue; }
    if (FAILED_HEADER.test(text)) {
      // The indented commands follow. Blank lines before the first one are skipped.
      const end = skipWhile(lines, i + 1, (t) => indented(t) || (!t.trim() && !commands.length));
      for (const [, t] of lines.slice(i + 1, end)) if (t.trim()) commands.push(formatCommand(t.trim()));
      i = end - 1;
      continue;
    }
    if (FAILING_HEADER.test(text)) {
      const end = skipWhile(lines, i + 1, indented);
      // xcodebuild lists a test once per failure. Keep one.
      for (const [, t] of lines.slice(i + 1, end)) if (!failingTests.includes(t.trim())) failingTests.push(t.trim());
      i = end - 1;
      continue;
    }
    if (UNDEF_ARCH.test(text)) {
      // Indented symbol lines follow. "referenced from:" goes with the next line.
      const end = skipWhile(lines, i + 1, (t) => /^\s/.test(t));
      let pendingSymbol = null;
      for (const [, raw] of lines.slice(i + 1, end)) {
        const t = raw.trim();
        if (t.endsWith('referenced from:')) pendingSymbol = t;
        else if (pendingSymbol) { linker.push(`${pendingSymbol} ${t}`); pendingSymbol = null; }
        else linker.push(t);
      }
      if (pendingSymbol) linker.push(pendingSymbol);
      // The "ld: symbol(s) not found" line closes the block.
      i = end < lines.length && LD_END.test(lines[end][1]) ? end : end - 1;
      continue;
    }
    if ((m = UNDEF_ONE.exec(text))) { linker.push(m[1]); continue; }
    if (LD_END.test(text)) { if (!linker.length) linker.push(text); continue; }
    if (CLANG_LINK.test(text)) { if (!linker.length) linker.push(text); continue; }
    if ((m = CRASH.exec(text))) {
      // Name the test that was running: the last "Test Case '…' started." line before the crash.
      const start = lines.slice(0, i).findLast(([, t]) => CASE_START.test(t));
      const name = start && CASE_START.exec(start[1])[1];
      addDiag('error', `${m[1]}:${m[2]}`, `${name ? `${name} : ` : ''}Fatal error: ${m[3]}`);
      continue;
    }
    if ((m = ST_ISSUE.exec(text))) {
      addDiag('error', `${m[3]}:${m[4]}:${m[5]}`, `${m[1]}${m[2] ? ` [${m[2]}]` : ''} : ${m[6]}`);
      continue;
    }
    if ((m = DIAG.exec(text))) {
      addDiag(m[4] === 'warning' ? 'warning' : 'error', [m[1], m[2], m[3]].filter(Boolean).join(':'), m[5]);
      continue;
    }
    if ((m = BARE.exec(text))) { addDiag('error', `L${lineno}`, m[1]); continue; }
    if ((m = TEST_CASE.exec(text) ?? ST_FAIL.exec(text)) && !testCases.includes(m[1])) testCases.push(m[1]);
  }

  const all = [...diags.values()];
  const errors = all.filter((d) => d.level === 'error');
  const warnings = all.filter((d) => d.level === 'warning');
  const tests = failingTests.length ? failingTests : testCases;
  const duplicates = rawDiags - all.length;

  const summary = [noun(errors.length, 'error')];
  if (warnings.length) summary.push(`${noun(warnings.length, 'warning')} (folded)`);
  if (duplicates > 0) summary.push(`${duplicates} duplicates folded`);
  if (linker.length) summary.push(noun(linker.length, 'undefined symbol'));
  if (tests.length) summary.push(noun(tests.length, 'failed test'));
  if (status) summary.push(status);

  const out = [summary.join(' · ')];
  const shownErrors = errors.slice(0, MAX_ITEMS);
  for (const d of shownErrors) out.push(`${d.where} ${d.msg}${d.count > 1 ? ` ×${d.count}` : ''}`);
  if (errors.length > MAX_ITEMS) out.push(`… ${errors.length - MAX_ITEMS} more errors`);
  const shownLinker = linker.slice(0, MAX_ITEMS);
  for (const s of shownLinker) out.push(`linker: ${s}`);
  if (linker.length > MAX_ITEMS) out.push(`… ${linker.length - MAX_ITEMS} more undefined symbols`);
  const shownTests = tests.slice(0, MAX_ITEMS);
  for (const t of shownTests) out.push(`test: ${t}`);
  if (tests.length > MAX_ITEMS) out.push(`… ${tests.length - MAX_ITEMS} more failed tests`);
  if (commands.length) {
    out.push('failed commands:');
    for (const c of commands.slice(0, MAX_COMMANDS)) out.push(`- ${c}`);
    if (commands.length > MAX_COMMANDS) out.push(`… ${commands.length - MAX_COMMANDS} more commands`);
  }
  return out.join('\n');
}
