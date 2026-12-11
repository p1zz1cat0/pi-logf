import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { describe, it } from 'node:test';
import { loadLines } from '../runner.ts';

describe('loadLines full read', () => {
  it('materializes lines, preserving line semantics', () => {
    const dir = mkdtempSync(path.join(os.tmpdir(), 'pi-logf-lines-'));
    try {
      const file = path.join(dir, 'small.log');
      writeFileSync(file, 'a\r\n\x1b[31mred\x1b[0m\nlast');
      const lines = loadLines(file);
      assert.ok(Array.isArray(lines));
      const expected: [number, string][] = [[1, 'a'], [2, 'red'], [3, 'last']];
      assert.deepEqual(lines, expected);
      // The whole array is in memory, so handlers can re-read or join it freely.
      assert.deepEqual([...lines], expected);
      assert.equal(lines.map(([, text]) => text).join('\n'), 'a\nred\nlast');

      const empty = path.join(dir, 'empty.log');
      writeFileSync(empty, '');
      assert.deepEqual(loadLines(empty), []);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
