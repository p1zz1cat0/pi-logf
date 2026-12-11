// Go build and test preset for logf. See skills/logf-preset/SKILL.md for the contract.
export const detect = /^(?:(?:ok  |FAIL|\?   )\t\S+| *--- (?:FAIL|PASS|SKIP): \S+ \(\d+(?:\.\d+)?s\)$|\S+\.go:\d+:\d+: \S|\S+\.go:\d+: syntax error:)/;

// Matches compiler errors: "a.go:12:5: msg" and "a.go:12: syntax error: msg".
const BUILD_ERR = /^(\S+\.go):(\d+)(?::(\d+))?: (.*)$/;
// Compiler continuation lines start with a tab directly after a compiler error.
const BUILD_CONT = /^\t(\S.*)$/;
// Matches "go test" lifecycle and result lines.
const TEST_RUN = /^=== (?:RUN|CONT)\s+(\S+)/;
const TEST_PAUSE = /^=== PAUSE\s+(\S+)/;
const TEST_RES = /^ *--- (FAIL|PASS|SKIP): (\S+) \((\d+(?:\.\d+)?s)\)$/;
// Matches indented testing.T log lines: "    foo_test.go:42: msg".
// Group 1 is the indent. Go indents the next lines of a multi-line message
// 4 more spaces, with no file:line (got/want blocks, testify output).
const TEST_LOG = /^( {4,})(\S+\.go:\d+: .*)$/;
// Matches package summary lines: "ok  \tpkg\t0.1s", "FAIL\tpkg [build failed]", "?   \tpkg\t[no test files]".
const PKG_RES = /^(ok  |FAIL|\?   )\t(\S+)(?:\t(.*)| (\[.*\]))?$/;
// Matches runtime panics and user stack frames.
const PANIC = /^panic: (.+)$/;
const STACK_FRAME = /^\t(\S+\.go:\d+)/;
const STD_FRAME = /\/src\/(?:runtime|testing)\//;

const MAX_ITEMS = 30;
// Lines per test. A testify block is about 6 lines.
const MAX_NOTES = 10;

const noun = (n, singular, plural = `${singular}s`) => `${n} ${n === 1 ? singular : plural}`;

function addNote(target, line) {
  if (target.notes.length < MAX_NOTES) target.notes.push(line);
  else target.extra += 1;
}

// Return the index of the first line at or after i that fails test.
function skipWhile(lines, i, test) {
  while (i < lines.length && test(lines[i][1])) i += 1;
  return i;
}

export default function run(lines) {
  const buildErrors = [];
  const panics = [];
  const failedTests = [];
  const pkgsFail = [];
  const pkgsOk = [];
  const pkgsNoTest = [];
  let passedTests = 0;
  let skippedTests = 0;

  // Log lines go to the last failed test (default output) or to the running test (-v).
  // This is state because -v and parallel tests interleave their output.
  let currentRun = null;
  let lastFail = null;
  const runNotes = new Map();

  for (let i = 0; i < lines.length; i++) {
    const [lineno, text] = lines[i];

    const pkg = PKG_RES.exec(text);
    if (pkg) {
      const [, status, name, tabDetail, bracketDetail] = pkg;
      const detail = (tabDetail ?? bracketDetail ?? '').trim();
      if (status === 'FAIL') pkgsFail.push({ name, detail });
      else if (status === 'ok  ') pkgsOk.push({ name, detail });
      else pkgsNoTest.push({ name, detail });
      currentRun = null;
      lastFail = null;
      continue;
    }

    const res = TEST_RES.exec(text);
    if (res) {
      const [, status, name, duration] = res;
      const saved = runNotes.get(name) ?? { notes: [], extra: 0 };
      runNotes.delete(name);
      if (status === 'FAIL') {
        lastFail = { name, duration, notes: saved.notes, extra: saved.extra };
        failedTests.push(lastFail);
      } else {
        if (status === 'PASS') passedTests += 1;
        else skippedTests += 1;
        lastFail = null;
      }
      currentRun = null;
      continue;
    }

    const runMatch = TEST_RUN.exec(text);
    if (runMatch) {
      currentRun = runMatch[1];
      lastFail = null;
      continue;
    }

    if (TEST_PAUSE.test(text)) {
      currentRun = null;
      lastFail = null;
      continue;
    }

    const logMatch = TEST_LOG.exec(text);
    if (logMatch) {
      let target = lastFail;
      if (!target && currentRun) {
        target = runNotes.get(currentRun);
        if (!target) {
          target = { notes: [], extra: 0 };
          runNotes.set(currentRun, target);
        }
      }
      if (target) {
        addNote(target, logMatch[2]);
        // Attach the next lines of a multi-line message: 4 more spaces of indent.
        const deeper = `${logMatch[1]}    `;
        const end = skipWhile(lines, i + 1, (t) => t.startsWith(deeper) && !TEST_LOG.test(t) && !TEST_RES.test(t));
        for (const [, t] of lines.slice(i + 1, end)) {
          // Tabs come from testify columns. Make them one space.
          const line = t.replace(/\s*\t\s*/g, ' ').trim();
          if (line) addNote(target, `  ${line}`);
        }
        i = end - 1;
      }
      continue;
    }

    const p = PANIC.exec(text);
    if (p) {
      // Find the first non-stdlib stack frame before the next panic or package result.
      let frame = null;
      for (let j = i + 1; j < lines.length && !PANIC.test(lines[j][1]) && !PKG_RES.test(lines[j][1]); j++) {
        const f = STACK_FRAME.exec(lines[j][1]);
        if (f && !STD_FRAME.test(f[1])) { frame = f[1]; break; }
      }
      panics.push({ lineno, msg: p[1], frame });
      lastFail = null;
      continue;
    }

    const b = BUILD_ERR.exec(text);
    if (b && (b[3] || b[4].startsWith('syntax error:'))) {
      // Attach at most 3 tab-indented lines that directly follow.
      const end = Math.min(skipWhile(lines, i + 1, (t) => BUILD_CONT.test(t)), i + 4);
      const msg = [b[4], ...lines.slice(i + 1, end).map(([, t]) => t.trim())].join('; ');
      buildErrors.push({ file: b[1], where: b[3] ? `${b[1]}:${b[2]}:${b[3]}` : `${b[1]}:${b[2]}`, msg });
      i = end - 1;
      lastFail = null;
      continue;
    }

    if (text === 'FAIL' || text === 'PASS') {
      currentRun = null;
      lastFail = null;
    }
  }

  // A parent test fails when a subtest fails. Show it only if it has its own notes.
  const failed = failedTests.filter((t) => t.notes.length > 0 || !failedTests.some((u) => u.name.startsWith(`${t.name}/`)));

  // Build line 1 summary with non-zero counts.
  const parts = [];
  if (buildErrors.length) {
    const files = new Set(buildErrors.map((e) => e.file));
    parts.push(noun(buildErrors.length, 'build error'));
    parts.push(noun(files.size, 'file'));
  }
  if (panics.length) parts.push(noun(panics.length, 'panic'));
  if (failed.length) parts.push(`${failed.length} failed`);
  if (passedTests) parts.push(`${passedTests} passed`);
  if (skippedTests) parts.push(`${skippedTests} skipped`);
  if (pkgsFail.length) parts.push(`${noun(pkgsFail.length, 'pkg')} failed`);
  if (pkgsOk.length) parts.push(`${noun(pkgsOk.length, 'pkg')} ok`);
  if (pkgsNoTest.length) parts.push(`${pkgsNoTest.length} no-test`);

  const hasProblem = buildErrors.length > 0 || panics.length > 0 || failed.length > 0 || pkgsFail.length > 0;
  const items = [];

  if (hasProblem) {
    for (const e of buildErrors) items.push(`${e.where} ${e.msg}`);
    for (const p of panics) {
      items.push(p.frame ? `L${p.lineno} panic: ${p.msg} (${p.frame})` : `L${p.lineno} panic: ${p.msg}`);
    }
    for (const t of failed) {
      const head = `FAIL ${t.name} (${t.duration})`;
      if (t.notes.length === 0) {
        items.push(head);
      } else {
        const kept = t.notes.map((n) => `  ${n}`);
        if (t.extra > 0) kept.push(`  … ${t.extra} more lines`);
        items.push([head, ...kept].join('\n'));
      }
    }
    for (const p of pkgsFail) {
      items.push(p.detail ? `FAIL ${p.name} ${p.detail}` : `FAIL ${p.name}`);
    }
  } else {
    for (const p of pkgsOk) items.push(p.detail ? `ok   ${p.name} ${p.detail}` : `ok   ${p.name}`);
    for (const p of pkgsNoTest) items.push(p.detail ? `?    ${p.name} ${p.detail}` : `?    ${p.name}`);
  }

  const shown = items.slice(0, MAX_ITEMS);
  if (items.length > MAX_ITEMS) shown.push(`… ${items.length - MAX_ITEMS} more`);
  return [parts.join(' · '), ...shown].join('\n');
}
